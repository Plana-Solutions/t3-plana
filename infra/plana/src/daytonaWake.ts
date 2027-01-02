// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Daytona from "@alchemy.run/daytona";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  SANDBOX_BOOT_STATUS_PATH,
  SANDBOX_ENROLLMENT_DIR,
  SANDBOX_ENROLLMENT_GRANT,
  type SandboxAccountRequest,
  type SandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as Layer from "effect/Layer";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { signProjectFilesToken } from "./projectFiles.ts";
import { signSandboxBackupToken } from "./sandboxBackup.ts";
import {
  buildServerAnswersProbeArgv,
  buildT3ConnectGrantArgv,
  decodeSandboxBootPhase,
  planaSandboxInput,
} from "./sandboxBlueprint.ts";

const LINK_TIMEOUT = Duration.seconds(45);
const SERVER_ANSWER_TIMEOUT = Duration.seconds(20);
const MAX_DELETE_SEARCH_PAGES = 20;
const SETTLE_TIMEOUT_MS = 60_000;
const FIND_MAX_RETRIES = 19;
const FIND_RETRY_DELAY = Duration.millis(500);

class DaytonaWakeError extends Schema.TaggedError<DaytonaWakeError>()("DaytonaWakeError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class SandboxWakeWorker extends Cloudflare.RpcWorker<SandboxWakeWorker>()("SandboxWake", {
  schema: EnvironmentWakeRpcs,
}) {}

export interface DaytonaWakeHandlersOptions {
  readonly client: Daytona.CreateSandboxClient;
  readonly runtimeContext: Alchemy.BaseRuntimeContext;
  readonly deleteBackup: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, { readonly message: string }, Alchemy.RuntimeContext>;
  readonly provisioning?:
    | {
        readonly relayUrl: string;
        readonly env: Readonly<Record<string, string>>;
        readonly requireBackup?: boolean | undefined;
        readonly backup?: {
          readonly key: Redacted.Redacted<string>;
          readonly credentialsUrl: string;
        };
      }
    | undefined;
}

const isRpcError = Schema.is(SandboxEnsureRpcError);
const isGoneStatus = (status: string | undefined) => status === "deleted" || status === "lost";

export const makeDaytonaWakeHandlers = ({
  client,
  runtimeContext,
  deleteBackup,
  provisioning,
}: DaytonaWakeHandlersOptions) => {
  // The relay gets the reason only; provider error text stays in this Worker's log.
  const runFor = <A, E>(
    environmentId: EnvironmentId,
    reason: SandboxEnsureErrorReason,
    effect: Effect.Effect<A, E, Alchemy.RuntimeContext>,
  ): Effect.Effect<A, SandboxEnsureRpcError, Alchemy.RuntimeContext> =>
    effect.pipe(
      Effect.tapError((cause) =>
        isRpcError(cause)
          ? Effect.void
          : Effect.logWarning("Sandbox request failed", { environmentId, reason, cause }),
      ),
      Effect.mapError((cause) =>
        isRpcError(cause) ? cause : new SandboxEnsureRpcError({ environmentId, reason }),
      ),
    );

  const accountAction =
    <E>(
      reason: SandboxEnsureErrorReason,
      run: (environmentId: EnvironmentId) => Effect.Effect<void, E, Alchemy.RuntimeContext>,
    ) =>
    ({ userId }: SandboxAccountRequest) => {
      const environmentId = sandboxEnvironmentIdForUser(userId);
      return runFor(environmentId, reason, run(environmentId));
    };

  // Long-polls Daytona until the sandbox reaches `status`; `wait` also returns at the next
  // settled state (`running`, `stopped`, `paused`). Undefined once the sandbox is gone.
  const waitForStatus = (sandboxId: string, wait: { wait: string } | { wait_exact: string }) =>
    client.waitMany({ ids: sandboxId, ...wait, timeout_ms: SETTLE_TIMEOUT_MS }).pipe(
      Effect.map(({ sandboxes }) => sandboxes.find((s) => s.id === sandboxId)?.status),
      Effect.map((status) => (status === undefined || isGoneStatus(status) ? undefined : status)),
    );
  const settle = (sandboxId: string) => waitForStatus(sandboxId, { wait: "running" });

  const wakeExisting = Effect.fn("DaytonaWake.wakeExisting")(function* (
    environmentId: EnvironmentId,
  ) {
    const found = yield* client.find(environmentId);
    if (!found) {
      return yield* new DaytonaWakeError({
        message: `Missing orgId for sandbox '${environmentId}' provisioning`,
      });
    }
    let status = found.status;
    if (status === "pausing" || status === "stopping") {
      const settled = yield* settle(found.sandbox.sandboxId);
      if (settled === undefined) {
        return yield* new DaytonaWakeError({
          message: `Daytona sandbox '${environmentId}' disappeared while ${status}`,
        });
      }
      status = settled;
    }
    if (status === "running") return found.sandbox;
    if (status === "paused") {
      yield* found.sandbox.resumeSandbox().pipe(Effect.catchTags({ Conflict: () => Effect.void }));
    } else if (status === "stopped") {
      yield* found.sandbox.startSandbox().pipe(Effect.catchTags({ Conflict: () => Effect.void }));
    }
    return yield* client.waitUntilRunning(found.sandbox.sandboxId);
  });

  const getOrCreate = Effect.fn("DaytonaWake.getOrCreate")(function* (
    config: NonNullable<DaytonaWakeHandlersOptions["provisioning"]>,
    environmentId: EnvironmentId,
    { userId, orgId }: SandboxEnsureRequest,
  ) {
    if (orgId === undefined) return yield* wakeExisting(environmentId);
    const { backup, requireBackup, relayUrl, env } = config;
    if (!backup && requireBackup) {
      return yield* new DaytonaWakeError({
        message: "PLANA_SANDBOX_BACKUP_KEY is required to provision sandboxes in prod",
      });
    }
    return yield* client.getOrCreate(
      environmentId,
      planaSandboxInput({
        environmentId,
        ownerUserId: userId,
        orgId,
        relayUrl,
        extraEnv: env,
        ...(backup && {
          backup: {
            credentialsUrl: backup.credentialsUrl,
            token: yield* signSandboxBackupToken(backup.key, environmentId),
          },
          projectFiles: {
            url: new URL(backup.credentialsUrl).origin,
            token: yield* signProjectFilesToken(backup.key, { environmentId, orgId, userId }),
          },
        }),
      }),
    );
  });

  const linkSandbox = Effect.fn("DaytonaWake.link")(function* (
    sandbox: Daytona.ScopedDaytonaSandbox,
    environmentId: EnvironmentId,
    { userId, orgId, linkGrant }: Extract<SandboxEnsureRequest, { linked: false }>,
  ) {
    const { labels } = yield* sandbox.getSandbox();
    if (
      labels?.["plana.org_id"] !== orgId ||
      labels["t3.user_id"] !== userId ||
      labels["t3.environment_id"] !== environmentId
    ) {
      return yield* new DaytonaWakeError({
        message: "Sandbox ownership changed before enrollment",
      });
    }
    // A retained disk may need live policy before the server can sign its new link proof.
    yield* sandbox.files.makeDir(SANDBOX_ENROLLMENT_DIR, { mode: "700" });
    yield* Effect.acquireRelease(sandbox.files.write(SANDBOX_ENROLLMENT_GRANT, linkGrant), () =>
      sandbox.files.remove(SANDBOX_ENROLLMENT_GRANT).pipe(Effect.orDie),
    );
    yield* sandbox
      .waitUntilReady(
        { command: buildServerAnswersProbeArgv({ environmentId }) },
        { timeout: SERVER_ANSWER_TIMEOUT },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new DaytonaWakeError({
              message: `Sandbox '${sandbox.sandboxId}' server did not answer within ${Duration.format(SERVER_ANSWER_TIMEOUT)}`,
              cause,
            }),
        ),
      );
    const linked = yield* sandbox.exec(buildT3ConnectGrantArgv({ environmentId, linkGrant }), {
      timeout: LINK_TIMEOUT,
    });
    if (linked.exitCode !== 0) {
      return yield* new DaytonaWakeError({
        message: `t3 connect --grant exited with code ${linked.exitCode}`,
        cause: linked.stderr.trim(),
      });
    }
  }, Effect.scoped);

  return EnvironmentWakeRpcs.toLayer({
    retainIdleTunnel: Effect.fn("SandboxWakeWorker.retainIdleTunnel")(function* (
      target: EnvironmentWakeTarget,
    ) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
      const found = yield* client
        .find(target.environmentId)
        .pipe(Effect.orElseSucceed(() => undefined));
      return found !== undefined && !isGoneStatus(found.status);
    }),

    ensureSandbox: Effect.fn("SandboxWakeWorker.ensureSandbox")(function* (
      request: SandboxEnsureRequest,
    ) {
      if (!provisioning) return { status: "unavailable" as const };
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      const sandbox = yield* runFor(
        environmentId,
        "ensure_failed",
        getOrCreate(provisioning, environmentId, request),
      );
      if (request.linked) return { status: "ready" as const, environmentId };
      yield* runFor(environmentId, "link_failed", linkSandbox(sandbox, environmentId, request));
      // Boot again with the persisted relay credential so startup-only org limits take effect.
      yield* runFor(
        environmentId,
        "restart_failed",
        sandbox
          .restartSandbox()
          .pipe(
            Effect.catchTags({ Conflict: () => Effect.void }),
            Effect.andThen(client.waitUntilRunning(sandbox.sandboxId)),
          ),
      );
      return { status: "starting" as const, environmentId };
    }),

    restartSandbox: accountAction(
      "restart_failed",
      Effect.fn("SandboxWakeWorker.restartSandbox")(function* (environmentId) {
        if (!provisioning)
          return yield* new SandboxEnsureRpcError({ environmentId, reason: "restart_failed" });
        const found = yield* client.find(environmentId);
        if (!found)
          return yield* new DaytonaWakeError({
            message: `Daytona sandbox '${environmentId}' was not found`,
          });
        yield* found.sandbox.restartSandbox();
        yield* client.waitUntilRunning(found.sandbox.sandboxId);
      }),
    ),

    stopSandbox: accountAction(
      "stop_failed",
      Effect.fn("SandboxWakeWorker.stopSandbox")(function* (environmentId) {
        // Search can miss a newly created sandbox for several seconds.
        const found = yield* client.find(environmentId).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(FIND_RETRY_DELAY),
            until: (found) => found !== undefined,
            times: FIND_MAX_RETRIES,
          }),
        );
        if (!found) return;
        const id = found.sandbox.sandboxId;
        let status: string | undefined = found.status;
        if (status !== "running" && status !== "paused" && status !== "stopped") {
          if (isGoneStatus(status)) return;
          status = yield* settle(id);
        }
        if (status === "running" || status === "paused") {
          yield* found.sandbox.stopSandbox();
          status = yield* waitForStatus(id, { wait_exact: "stopped" });
        }
        if (status === undefined || status === "stopped") return;
        return yield* new SandboxEnsureRpcError({ environmentId, reason: "stop_failed" });
      }),
    ),

    deleteSandbox: accountAction(
      "delete_failed",
      Effect.fn("SandboxWakeWorker.deleteSandbox")(function* (environmentId) {
        const findLiveMatches = Effect.fnUntraced(function* () {
          const liveIds: Array<string> = [];
          let cursor: string | undefined;
          let pages = 0;
          do {
            const page = yield* client.search({
              labels: { name: environmentId },
              ...(cursor ? { cursor } : {}),
            });
            for (const s of page.sandboxes) {
              if ((s.name === undefined || s.name === environmentId) && !isGoneStatus(s.status)) {
                liveIds.push(s.id);
              }
            }
            cursor = page.next_cursor ?? undefined;
            pages += 1;
          } while (cursor && pages < MAX_DELETE_SEARCH_PAGES);
          return { liveIds, truncated: cursor !== undefined };
        });

        const initial = yield* findLiveMatches();
        yield* Effect.forEach(initial.liveIds, (id) => client.delete(id), { discard: true });
        const remaining = initial.liveIds.length > 0 ? yield* findLiveMatches() : undefined;
        if (initial.truncated || remaining?.truncated || (remaining?.liveIds.length ?? 0) > 0) {
          return yield* new SandboxEnsureRpcError({ environmentId, reason: "delete_pending" });
        }
        yield* deleteBackup(environmentId);
      }),
    ),

    keepSandboxAwake: accountAction(
      "keep_awake_failed",
      Effect.fn("SandboxWakeWorker.keepSandboxAwake")(function* (environmentId) {
        if (!provisioning) return;
        const found = yield* client.find(environmentId);
        if (found?.status === "running") yield* found.sandbox.resetSandboxIdleTimer();
      }),
    ),

    probeBootPhase: Effect.fn("SandboxWakeWorker.probeBootPhase")(function* (
      request: SandboxAccountRequest,
    ) {
      if (!provisioning) return null;
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      return yield* Effect.gen(function* () {
        const found = yield* client.find(environmentId);
        if (found?.status !== "running") return null;
        return decodeSandboxBootPhase(
          yield* found.sandbox.files.readText(SANDBOX_BOOT_STATUS_PATH),
        );
      }).pipe(Effect.orElseSucceed(() => null));
    }),
  }).pipe(Layer.provide(Layer.succeed(Alchemy.RuntimeContext, runtimeContext)));
};

export const makeSandboxWakeHttpEffect = RpcServer.toHttpEffect(EnvironmentWakeRpcs).pipe(
  Effect.provide(RpcSerialization.layerNdjson),
);
