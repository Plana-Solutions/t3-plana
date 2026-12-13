import type * as Cloudflare from "@alchemy.run/cloudflare";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { eq } from "drizzle-orm";

import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayDb from "../db.ts";
import { relayAccountDeletions } from "../persistence/schema.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";
import * as SandboxWake from "./SandboxWake.ts";

export const SandboxEnsureJob = Schema.Struct({
  userId: TrimmedNonEmptyString,
  orgId: TrimmedNonEmptyString,
});
export type SandboxEnsureJob = typeof SandboxEnsureJob.Type;
const decodeJob = Schema.decodeUnknownEffect(SandboxEnsureJob);
const decodeCreatedUser = Schema.decodeUnknownEffect(
  Schema.Struct({ id: TrimmedNonEmptyString, orgId: TrimmedNonEmptyString }),
);

export class SandboxEnsureQueue extends Context.Service<
  SandboxEnsureQueue,
  { readonly send: (job: SandboxEnsureJob) => Effect.Effect<void, Cloudflare.Queues.SendError> }
>()("t3code-relay/environments/SandboxEnsureQueue") {}

export const layerNoop = Layer.succeed(SandboxEnsureQueue, {
  send: Effect.fn("SandboxEnsureQueue.send")(() => Effect.void),
});

export const handleUserCreated = Effect.fn("relay.sandbox_ensure.user_created")(function* (
  data: unknown,
) {
  const ensures = yield* SandboxEnsureQueue;
  const user = yield* decodeCreatedUser(data).pipe(Effect.option);
  if (user._tag === "None") return HttpServerResponse.empty({ status: 400 });
  return yield* ensures.send({ userId: user.value.id, orgId: user.value.orgId }).pipe(
    Effect.as(HttpServerResponse.empty({ status: 200 })),
    Effect.catch((cause) =>
      Effect.logError("Could not queue a new account's sandbox", { cause }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 500 })),
      ),
    ),
  );
});

const hasPendingDeletion = Effect.fn("relay.sandbox_ensure.has_pending_deletion")(function* (
  userId: string,
) {
  const rows = yield* (yield* RelayDb.RelayDb)
    .select({ userId: relayAccountDeletions.userId })
    .from(relayAccountDeletions)
    .where(eq(relayAccountDeletions.userId, userId))
    .limit(1)
    .pipe(
      Effect.mapError(
        (cause) =>
          new EnvironmentWakeClient.SandboxEnsureError({ reason: "deletion_lookup_failed", cause }),
      ),
    );
  return rows.length > 0;
});

const SANDBOX_LINK_GRANT_TTL_SECONDS = 5 * 60;
export const SANDBOX_ENSURE_DEADLINE_MS = 65_000;
const ENSURE_RESPONSE_MARGIN_MS = 5_000;

export const ensureUnlinkedSandbox = Effect.fn("relay.sandbox_ensure.ensure_unlinked")(function* (
  userId: string,
  orgId: string,
) {
  const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
  const linkGrant = yield* (yield* RelayTokens.RelayTokens).issueLinkChallenge({
    userId,
    environmentId: sandboxEnvironmentIdForUser(userId),
    request: {
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
    },
    jti: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
    issuedAtEpochSeconds: now,
    expiresAtEpochSeconds: now + SANDBOX_LINK_GRANT_TTL_SECONDS,
  });
  return yield* (yield* SandboxWake.SandboxWake).ensureUnlinked({ userId, orgId, linkGrant });
});

export const ensureForAccount = Effect.fn("relay.sandbox_ensure.ensure_for_account")(function* ({
  userId,
  orgId,
}: {
  readonly userId: string;
  readonly orgId?: string | undefined;
}) {
  const waitUntil =
    (yield* Clock.currentTimeMillis) + SANDBOX_ENSURE_DEADLINE_MS - ENSURE_RESPONSE_MARGIN_MS;
  if (yield* hasPendingDeletion(userId)) return { status: "unavailable" as const };
  const environmentId = sandboxEnvironmentIdForUser(userId);
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const existing = yield* links.getForUser({ userId, environmentId });
  let link = existing;
  if (!link) {
    if (orgId === undefined) {
      return yield* new EnvironmentWakeClient.SandboxEnsureError({ reason: "org_required" });
    }
    const result = yield* ensureUnlinkedSandbox(userId, orgId);
    if (result.status !== "starting") return result;
    if (yield* hasPendingDeletion(userId)) return { status: "unavailable" as const };
    link = yield* links.getForUser({ userId, environmentId });
    if (link === null) return result;
  }
  const wake = yield* SandboxWake.SandboxWake;
  if (orgId !== undefined) {
    if (existing && wake.setSelectedOrgId) yield* wake.setSelectedOrgId(userId, orgId);
    const policyProxy = yield* Effect.serviceOption(RelayPolicyProxy.RelayPolicyProxy);
    if (Option.isSome(policyProxy)) yield* policyProxy.value.invalidate(userId);
  }
  const remaining = waitUntil - (yield* Clock.currentTimeMillis);
  if (remaining <= 0) return { status: "starting" as const, environmentId };
  const readiness = yield* wake.awaitReady(
    { userId, environmentId, httpBaseUrl: link.endpoint.httpBaseUrl },
    Duration.millis(remaining),
  );
  if (readiness.status === "failed") {
    return yield* new EnvironmentWakeClient.SandboxEnsureError({ reason: readiness.reason });
  }
  return { status: readiness.status, environmentId };
});

export const linkGrantAccount = Effect.fn("relay.sandbox_link_grant.account")(function* (
  proof: string,
) {
  const challenge = Option.getOrUndefined(
    yield* decodeRelayJwt(proof).pipe(Effect.option),
  )?.challenge;
  const grant =
    typeof challenge === "string"
      ? Option.getOrUndefined(yield* decodeRelayJwt(challenge).pipe(Effect.option))
      : undefined;
  if (typeof grant?.sub !== "string" || typeof grant?.environmentId !== "string") {
    return yield* new EnvironmentLinker.EnvironmentLinkProofInvalid({
      userId: "unknown",
      environmentId: "unknown",
      reason: "challenge_invalid",
      stage: "verify_challenge",
    });
  }
  return grant.sub;
});

const ensure = Effect.fn("relay.sandbox_ensure_queue.ensure")(function* (body: unknown) {
  const { userId, orgId } = yield* decodeJob(body);
  const environmentId = sandboxEnvironmentIdForUser(userId);
  yield* Effect.annotateCurrentSpan({ "relay.user_id": userId, "relay.org_id": orgId });
  if (
    (yield* (yield* EnvironmentLinks.EnvironmentLinks).getForUser({ userId, environmentId })) !==
    null
  ) {
    return "linked";
  }
  if (yield* hasPendingDeletion(userId)) return "deleted";
  return (yield* ensureUnlinkedSandbox(userId, orgId)).status;
});

export const processMessage = Effect.fn("relay.sandbox_ensure_queue.process_message")(function* (
  message: Cloudflare.Queues.Message<unknown>,
) {
  yield* ensure(message.body).pipe(
    Effect.matchCauseEffect({
      onFailure: Effect.fnUntraced(function* (cause) {
        const failure = Cause.findErrorOption(cause);
        if (Option.isSome(failure)) {
          if (failure.value._tag === "SchemaError") message.ack();
          else message.retry();
          yield* Effect.logWarning("Sandbox ensure failed", {
            messageId: message.id,
            errorTag: failure.value._tag,
          });
          return;
        }
        message.retry();
        const defect = Cause.squash(cause);
        yield* Effect.logError("Sandbox ensure crashed", {
          messageId: message.id,
          defectName: defect instanceof Error ? defect.name : typeof defect,
        });
      }),
      onSuccess: (outcome) =>
        Effect.sync(() => message.ack()).pipe(
          Effect.andThen(Effect.logInfo("Ensured a new account's sandbox", { outcome })),
        ),
    }),
  );
});
