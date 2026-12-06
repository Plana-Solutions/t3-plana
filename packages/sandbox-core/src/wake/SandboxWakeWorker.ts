// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcError,
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  SandboxEnsureRpcError,
  type SandboxEnsureErrorReason,
  type SandboxEnsureRequest,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schedule from "effect/Schedule";

import type { ConnectLinkPrompt } from "../bootstrap/sandboxBlueprint.ts";
import * as DaytonaSandbox from "../daytona/DaytonaSandbox.ts";
import type { DaytonaV2BootstrapError } from "../daytona/DaytonaV2SandboxBootstrap.ts";

/**
 * Creates and links an account's own sandbox. A worker without this service answers
 * `unavailable` to `ensureSandbox`.
 */
export class SandboxProvisioner extends Context.Service<
  SandboxProvisioner,
  {
    readonly createRequest: (input: {
      readonly userId: string;
      readonly environmentId: EnvironmentId;
    }) => DaytonaSandbox.DaytonaSandboxCreateInput;
    /**
     * Makes sure the sandbox runs its link-then-serve process and says where that process is.
     * `needs_approval`: it waits for `userId` to approve its device code; repeated calls keep one
     * code. `authorized`: the sandbox holds a credential, so the process is the server or about
     * to be. With `linked`, a live process is left alone and only a dead one is started again.
     */
    readonly startLink: (input: {
      readonly userId: string;
      readonly environmentId: EnvironmentId;
      readonly externalId: string;
      readonly linked: boolean;
    }) => Effect.Effect<
      | ({ readonly status: "needs_approval" } & ConnectLinkPrompt)
      | { readonly status: "authorized" },
      DaytonaV2BootstrapError
    >;
  }
>()("@t3tools/sandbox-core/wake/SandboxWakeWorker/SandboxProvisioner") {}

/**
 * Modular Alchemy `Cloudflare.RpcWorker` declaration for `EnvironmentWakeRpcs`.
 * `infra/relay` calls this Worker over a service binding (`Cloudflare.Workers.Fetch`);
 * `infra/plana` provides the runtime implementation via `SandboxWakeWorker.make(...)`.
 */
export class SandboxWakeWorker extends Cloudflare.RpcWorker<SandboxWakeWorker>()("SandboxWake", {
  schema: EnvironmentWakeRpcs,
}) {}

const SANDBOX_LOOKUP_TIMEOUT = Duration.seconds(2);

/**
 * Implements `EnvironmentWakeRpcs` handlers on top of `DaytonaSandbox`.
 */
export const layerEnvironmentWakeRpcHandlers = EnvironmentWakeRpcs.toLayer(
  Effect.gen(function* () {
    const daytona = yield* DaytonaSandbox.DaytonaSandbox;
    const provisioner = yield* Effect.serviceOption(SandboxProvisioner);

    return {
      ensureSandbox: Effect.fn("SandboxWakeWorker.ensureSandbox")(function* (
        request: SandboxEnsureRequest,
      ) {
        if (Option.isNone(provisioner)) {
          return { status: "unavailable" as const };
        }
        // The id and the sandbox both come from the caller's account id, and the lookup matches
        // the owner label, so no call reaches another account's sandbox.
        const environmentId = sandboxEnvironmentIdForUser(request.userId);
        const failEnsure = (reason: SandboxEnsureErrorReason) => () =>
          new SandboxEnsureRpcError({ environmentId, reason });
        const find = daytona
          .findByEnvironment({ userId: request.userId, environmentId })
          .pipe(Effect.mapError(failEnsure("lookup_failed")));

        const existing = yield* find;
        const externalId = Option.isSome(existing)
          ? existing.value
          : yield* daytona
              .create(provisioner.value.createRequest({ userId: request.userId, environmentId }))
              .pipe(
                Effect.map((created) => created.externalId),
                // The sandbox is named after the environment id, so a concurrent create for the
                // account fails with Conflict. The first one's sandbox is then used; a label search
                // can lag a create by a few seconds.
                Effect.catchTags({
                  DaytonaSandboxConflictError: (conflictError) =>
                    find.pipe(
                      Effect.filterOrFail(Option.isSome, () => conflictError),
                      Effect.retry({ times: 5, schedule: Schedule.spaced(Duration.seconds(1)) }),
                      Effect.map((found) => found.value),
                      Effect.mapError(failEnsure("create_failed")),
                    ),
                  DaytonaSandboxError: failEnsure("create_failed"),
                }),
              );

        if (Option.isSome(existing)) {
          yield* daytona
            .wake({ environmentId, externalId })
            .pipe(Effect.mapError(failEnsure("wake_failed")));
        }
        // Also for a linked sandbox: its server does not survive a stop and start, so it is
        // started again here before the answer says `ready`.
        const prompt = yield* provisioner.value
          .startLink({ userId: request.userId, environmentId, externalId, linked: request.linked })
          .pipe(Effect.mapError(failEnsure("link_failed")));
        if (prompt.status === "authorized") {
          // Without the relay's link the server is still registering; the caller asks again.
          return {
            status: request.linked ? ("ready" as const) : ("starting" as const),
            environmentId,
          };
        }
        return {
          status: "needs_approval" as const,
          environmentId,
          verificationUri: prompt.verificationUri,
          userCode: prompt.userCode,
        };
      }),
      wake: Effect.fn("SandboxWakeWorker.wake")(function* (target: EnvironmentWakeTarget) {
        // Every connect asks, and most environments are not sandboxes. A lookup that fails or
        // stalls answers `noop`, so the connect goes on as it would without a wake worker.
        const lookup = yield* daytona.findByEnvironment(target).pipe(
          Effect.timeoutOption(SANDBOX_LOOKUP_TIMEOUT),
          Effect.map(
            Option.match({
              onNone: () => Result.fail("timed_out" as const),
              onSome: (found) => Result.succeed(found),
            }),
          ),
          Effect.catch((error) => Effect.succeed(Result.fail(error._tag))),
        );
        if (Result.isFailure(lookup)) {
          yield* Effect.logWarning("Sandbox lookup failed; continuing without a wake", {
            environmentId: target.environmentId,
            reason: lookup.failure,
          });
          return { outcome: "noop" as const };
        }
        const externalIdOption = lookup.success;
        if (Option.isNone(externalIdOption)) {
          return { outcome: "noop" as const };
        }
        const woken = yield* daytona
          .wake({
            environmentId: target.environmentId,
            externalId: externalIdOption.value,
          })
          .pipe(
            Effect.catchTags({
              DaytonaSandboxNotFoundError: () =>
                Effect.fail(
                  new EnvironmentWakeRpcError({
                    environmentId: target.environmentId,
                    reason: "wake_failed",
                  }),
                ),
              DaytonaSandboxWakeError: (error) =>
                Effect.fail(
                  new EnvironmentWakeRpcError({
                    environmentId: target.environmentId,
                    reason: error.reason === "timeout" ? "wake_timed_out" : "wake_failed",
                  }),
                ),
            }),
          );
        return { outcome: woken.outcome };
      }),
      retainIdleTunnel: Effect.fn("SandboxWakeWorker.retainIdleTunnel")(function* (
        target: EnvironmentWakeTarget,
      ) {
        return yield* daytona.findByEnvironment(target).pipe(
          Effect.map(Option.isSome),
          // Fail safe: retain the tunnel if the lookup fails transiently.
          Effect.orElseSucceed(() => true),
        );
      }),
    };
  }),
);

/**
 * Builds the `RpcServer.toHttpEffect` handler expected by `SandboxWakeWorker.make(...)`.
 * NDJSON matches the client the relay builds with `RpcClient.layerProtocolHttp`.
 */
export const makeSandboxWakeHttpEffect = RpcServer.toHttpEffect(EnvironmentWakeRpcs).pipe(
  Effect.provide(RpcSerialization.layerNdjson),
);
