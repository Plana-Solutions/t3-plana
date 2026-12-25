// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Daytona from "@alchemy.run/daytona";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  SANDBOX_BOOT_STATUS_PATH,
  type SandboxAccountRequest,
  type SandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";

import { signProjectFilesToken } from "./projectFiles.ts";
import { signSandboxBackupToken, signSandboxBackupTokenV1 } from "./sandboxBackup.ts";
import {
  buildServerAnswersProbeArgv,
  buildT3ConnectGrantArgv,
  decodeSandboxBootPhase,
  planaSandboxInput,
} from "./sandboxBlueprint.ts";

const LINK_TIMEOUT = Duration.seconds(45);
const SERVER_ANSWER_TIMEOUT = Duration.seconds(20);
const MAX_DELETE_SEARCH_PAGES = 20;
const DELETE_STABLE_ABSENCE_POLLS = 4;
const DELETE_STABLE_ABSENCE_MIN_MS = 10_000;
const DELETE_MAX_POLLS = 40;
const STOP_STABLE_POLLS = 4;
const STOP_STABLE_MIN_MS = 5_000;
const STOP_MAX_POLLS = 40;
const TRANSITIONAL_SETTLE_MAX_POLLS = 20;
const TRANSITIONAL_SETTLE_DELAY = Duration.millis(500);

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
  /** Optional Daytona physical sandbox name prefix (e.g. `pr-66-`) for preview isolation. */
  readonly sandboxNamePrefix?: string | undefined;
  readonly provisioning?:
    | {
        readonly relayUrl: string;
        readonly env?: Readonly<Record<string, string>>;
        readonly requireBackup?: boolean | undefined;
        readonly backup?: {
          readonly key: Redacted.Redacted<string>;
          readonly tokenFormat?: "v1" | "v2" | undefined;
          readonly getCredentialsUrl: Effect.Effect<
            string | undefined,
            never,
            Alchemy.RuntimeContext
          >;
        };
      }
    | undefined;
}

const isRpcError = Schema.is(SandboxEnsureRpcError);
const isGoneStatus = (status: string | undefined) => status === "deleted" || status === "lost";
const isStopSettledStatus = (status: string | undefined) =>
  isGoneStatus(status) || status === "deleting" || status === "failed" || status === "stopped";

export const makeDaytonaWakeHandlers = ({
  client,
  runtimeContext,
  deleteBackup,
  sandboxNamePrefix,
  provisioning,
}: DaytonaWakeHandlersOptions) => {
  const sandboxNameFor = (environmentId: EnvironmentId): string =>
    sandboxNamePrefix ? `${sandboxNamePrefix}${environmentId}` : environmentId;
  const provideRuntime = <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
    Effect.provideService(effect, Alchemy.RuntimeContext, runtimeContext);

  // The relay gets the reason only; provider error text stays in this Worker's log.
  const runFor = <A, E>(
    environmentId: EnvironmentId,
    reason: SandboxEnsureErrorReason,
    effect: Effect.Effect<A, E, Alchemy.RuntimeContext>,
  ): Effect.Effect<A, SandboxEnsureRpcError> =>
    effect.pipe(
      provideRuntime,
      Effect.tapError((cause) =>
        isRpcError(cause)
          ? Effect.void
          : Effect.logWarning("Sandbox request failed", { environmentId, reason, cause }),
      ),
      Effect.mapError((cause) =>
        isRpcError(cause) ? cause : new SandboxEnsureRpcError({ environmentId, reason }),
      ),
    );

  const wakeExisting = Effect.fn("DaytonaWake.wakeExisting")(function* (
    environmentId: EnvironmentId,
  ) {
    const sandboxName = sandboxNameFor(environmentId);
    let found = yield* client.find(sandboxName);
    if (!found) {
      return yield* new DaytonaWakeError({
        message: `Missing orgId for sandbox '${environmentId}' provisioning`,
      });
    }
    // Wait for transitional pausing/stopping states to settle before calling resume/start.
    for (
      let poll = 0;
      (found.status === "pausing" || found.status === "stopping") &&
      poll < TRANSITIONAL_SETTLE_MAX_POLLS;
      poll += 1
    ) {
      yield* Effect.sleep(TRANSITIONAL_SETTLE_DELAY);
      const next = yield* client.find(sandboxName);
      if (!next) {
        return yield* new DaytonaWakeError({
          message: `Daytona sandbox '${environmentId}' disappeared while ${found.status}`,
        });
      }
      found = next;
    }
    if (found.status === "running") return found.sandbox;
    if (found.status === "paused") {
      yield* found.sandbox.resumeSandbox().pipe(Effect.catchTags({ Conflict: () => Effect.void }));
    } else if (found.status === "stopped") {
      yield* found.sandbox.startSandbox().pipe(Effect.catchTags({ Conflict: () => Effect.void }));
    }
    return yield* client.waitUntilRunning(found.sandbox.sandboxId);
  });

  const getOrCreate = Effect.fn("DaytonaWake.getOrCreate")(function* (input: {
    readonly userId: string;
    readonly environmentId: EnvironmentId;
    readonly orgId?: string | undefined;
  }) {
    if (input.orgId === undefined) return yield* wakeExisting(input.environmentId);
    if (!provisioning) return yield* new DaytonaWakeError({ message: "Provisioning is disabled" });

    let backup: { readonly credentialsUrl: string; readonly token: string } | undefined;
    let projectFiles: { readonly url: string; readonly token: string } | undefined;
    if (provisioning.backup) {
      const credentialsUrl = yield* provisioning.backup.getCredentialsUrl;
      if (credentialsUrl) {
        backup = {
          credentialsUrl,
          // Default to v1 issuance until Policy with dual-format verification is live and stable.
          token:
            provisioning.backup.tokenFormat === "v2"
              ? yield* signSandboxBackupToken(provisioning.backup.key, input)
              : yield* signSandboxBackupTokenV1(provisioning.backup.key, input.environmentId),
        };
        projectFiles = {
          url: new URL(credentialsUrl).origin,
          token: yield* signProjectFilesToken(provisioning.backup.key, {
            environmentId: input.environmentId,
            orgId: input.orgId,
            userId: input.userId,
          }),
        };
      } else {
        yield* Effect.logWarning("PlanaPolicyApi has no URL, so new sandboxes are not backed up");
      }
    }
    if (!backup && provisioning.requireBackup) {
      return yield* new DaytonaWakeError({
        message:
          "PLANA_SANDBOX_BACKUP_KEY and backup credentials URL are required to provision sandboxes in prod",
      });
    }
    return yield* client.getOrCreate(
      sandboxNameFor(input.environmentId),
      planaSandboxInput({
        environmentId: input.environmentId,
        ownerUserId: input.userId,
        orgId: input.orgId,
        relayUrl: provisioning.relayUrl,
        ...(provisioning.env ? { extraEnv: provisioning.env } : {}),
        ...(backup ? { backup } : {}),
        ...(projectFiles ? { projectFiles } : {}),
      }),
    );
  });

  const linkSandbox = Effect.fn("DaytonaWake.link")(function* (
    sandbox: Daytona.ScopedDaytonaSandbox,
    environmentId: EnvironmentId,
    linkGrant: string,
  ) {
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
  });

  const searchNamedSandboxes = Effect.fnUntraced(function* (sandboxName: string) {
    const statusesById = new Map<string, Set<string | undefined>>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = yield* client.search({
        labels: { name: sandboxName },
        ...(cursor ? { cursor } : {}),
      });
      for (const s of page.sandboxes) {
        if (s.name === undefined || s.name === sandboxName) {
          let statuses = statusesById.get(s.id);
          if (statuses === undefined) {
            statuses = new Set();
            statusesById.set(s.id, statuses);
          }
          statuses.add(s.status);
        }
      }
      cursor = page.next_cursor ?? undefined;
      pages += 1;
    } while (cursor && pages < MAX_DELETE_SEARCH_PAGES);
    return { statusesById, truncated: cursor !== undefined };
  });

  return EnvironmentWakeRpcs.toLayer({
    retainIdleTunnel: Effect.fn("SandboxWakeWorker.retainIdleTunnel")(function* (
      target: EnvironmentWakeTarget,
    ) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
      const found = yield* client.find(sandboxNameFor(target.environmentId)).pipe(
        provideRuntime,
        Effect.orElseSucceed(() => undefined),
      );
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
        getOrCreate({ userId: request.userId, environmentId, orgId: request.orgId }),
      );
      if (request.linked) return { status: "ready" as const, environmentId };
      yield* runFor(
        environmentId,
        "link_failed",
        linkSandbox(sandbox, environmentId, request.linkGrant),
      );
      // Boot again with the persisted relay credential so startup-only org limits take effect.
      if (
        provisioning.env?.T3CODE_RELAY_POLICY === "1" &&
        !provisioning.env.T3CODE_POLICY_URL?.trim()
      ) {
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
      }
      return { status: "starting" as const, environmentId };
    }),

    restartSandbox: Effect.fn("SandboxWakeWorker.restartSandbox")(function* (
      request: SandboxAccountRequest,
    ) {
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      if (!provisioning) {
        return yield* new SandboxEnsureRpcError({ environmentId, reason: "restart_failed" });
      }
      yield* runFor(
        environmentId,
        "restart_failed",
        Effect.gen(function* () {
          const found = yield* client.find(sandboxNameFor(environmentId));
          if (!found) {
            return yield* new DaytonaWakeError({
              message: `Daytona sandbox '${environmentId}' was not found`,
            });
          }
          yield* found.sandbox.restartSandbox();
          yield* client.waitUntilRunning(found.sandbox.sandboxId);
        }),
      );
    }),

    stopSandbox: Effect.fn("SandboxWakeWorker.stopSandbox")(function* ({
      userId,
    }: SandboxAccountRequest) {
      const environmentId = sandboxEnvironmentIdForUser(userId);
      const sandboxName = sandboxNameFor(environmentId);
      yield* runFor(
        environmentId,
        "stop_failed",
        Effect.gen(function* () {
          // Paginate all matching sandboxes, resolve duplicate rows conservatively, and require
          // a settled window after the last active observation before acknowledging removal.
          const observedLiveIds = new Set<string>();
          const stopRequestedIds = new Set<string>();
          const settledIds = new Set<string>();
          let consecutiveClean = 0;
          let cleanStartMs: number | undefined;
          for (let poll = 0; poll < STOP_MAX_POLLS; poll++) {
            const { statusesById, truncated } = yield* searchNamedSandboxes(sandboxName);
            if (truncated) {
              return yield* new SandboxEnsureRpcError({ environmentId, reason: "stop_failed" });
            }
            let hasActive = false;
            for (const [id, statuses] of statusesById) {
              const allSettled = [...statuses].every(isStopSettledStatus);
              if (allSettled) {
                settledIds.add(id);
                stopRequestedIds.delete(id);
                continue;
              }
              hasActive = true;
              observedLiveIds.add(id);
              settledIds.delete(id);
              const stoppable = statuses.has("running") || statuses.has("paused");
              if (!stopRequestedIds.has(id) && stoppable) {
                const handle = yield* client.get(id);
                if (handle !== undefined) {
                  const accepted = yield* handle
                    .stopSandbox()
                    .pipe(
                      Effect.as(true),
                      Effect.catchTags({ Conflict: () => Effect.succeed(false) }),
                    );
                  if (accepted) {
                    stopRequestedIds.add(id);
                  }
                }
              }
            }
            const allObservedSettled = [...observedLiveIds].every((id) => settledIds.has(id));
            if (!hasActive && allObservedSettled) {
              const now = yield* Clock.currentTimeMillis;
              if (cleanStartMs === undefined) cleanStartMs = now;
              consecutiveClean += 1;
              if (
                consecutiveClean >= STOP_STABLE_POLLS &&
                now - cleanStartMs >= STOP_STABLE_MIN_MS
              ) {
                return;
              }
            } else {
              consecutiveClean = 0;
              cleanStartMs = undefined;
            }
            if (poll < STOP_MAX_POLLS - 1) {
              yield* Effect.sleep(TRANSITIONAL_SETTLE_DELAY);
            }
          }
          return yield* new SandboxEnsureRpcError({ environmentId, reason: "stop_failed" });
        }),
      );
    }),

    deleteSandbox: Effect.fn("SandboxWakeWorker.deleteSandbox")(function* (
      request: SandboxAccountRequest,
    ) {
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      const sandboxName = sandboxNameFor(environmentId);
      const findLiveMatches = Effect.fnUntraced(function* () {
        const { statusesById, truncated } = yield* searchNamedSandboxes(sandboxName);
        const liveIds: Array<string> = [];
        for (const [id, statuses] of statusesById) {
          if ([...statuses].some((status) => !isGoneStatus(status))) {
            liveIds.push(id);
          }
        }
        return { liveIds, truncated };
      });

      yield* runFor(
        environmentId,
        "delete_failed",
        Effect.gen(function* () {
          // Require both consecutive complete empty searches and a minimum elapsed settling window
          // (reset on any live match) so Daytona search-index lag cannot drop an undiscovered sandbox.
          const deletedIds = new Set<string>();
          let consecutiveEmpty = 0;
          let absenceStartMs: number | undefined;
          for (let poll = 0; poll < DELETE_MAX_POLLS; poll += 1) {
            const matches = yield* findLiveMatches();
            if (matches.truncated) {
              return yield* new SandboxEnsureRpcError({ environmentId, reason: "delete_pending" });
            }
            if (matches.liveIds.length > 0) {
              consecutiveEmpty = 0;
              absenceStartMs = undefined;
              const toDelete = matches.liveIds.filter((id) => !deletedIds.has(id));
              if (toDelete.length > 0) {
                yield* Effect.forEach(toDelete, (id) => client.delete(id), { discard: true });
                for (const id of toDelete) deletedIds.add(id);
              }
            } else {
              const now = yield* Clock.currentTimeMillis;
              if (absenceStartMs === undefined) absenceStartMs = now;
              consecutiveEmpty += 1;
              if (
                consecutiveEmpty >= DELETE_STABLE_ABSENCE_POLLS &&
                now - absenceStartMs >= DELETE_STABLE_ABSENCE_MIN_MS
              ) {
                yield* deleteBackup(environmentId);
                return;
              }
            }
            if (poll < DELETE_MAX_POLLS - 1) {
              yield* Effect.sleep(TRANSITIONAL_SETTLE_DELAY);
            }
          }
          return yield* new SandboxEnsureRpcError({ environmentId, reason: "delete_pending" });
        }),
      );
    }),

    keepSandboxAwake: Effect.fn("SandboxWakeWorker.keepSandboxAwake")(function* (
      request: SandboxAccountRequest,
    ) {
      if (!provisioning) return;
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      yield* runFor(
        environmentId,
        "keep_awake_failed",
        Effect.gen(function* () {
          const found = yield* client.find(sandboxNameFor(environmentId));
          if (found?.status === "running") yield* found.sandbox.resetSandboxIdleTimer();
        }),
      );
    }),

    probeBootPhase: Effect.fn("SandboxWakeWorker.probeBootPhase")(function* (
      request: SandboxAccountRequest,
    ) {
      if (!provisioning) return null;
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      return yield* Effect.gen(function* () {
        const found = yield* client.find(sandboxNameFor(environmentId));
        if (found?.status !== "running") return null;
        const text = yield* found.sandbox.files
          .readText(SANDBOX_BOOT_STATUS_PATH)
          .pipe(Effect.option);
        return Option.isSome(text) ? decodeSandboxBootPhase(text.value) : null;
      }).pipe(
        provideRuntime,
        Effect.orElseSucceed(() => null),
      );
    }),
  });
};

export const makeSandboxWakeHttpEffect = RpcServer.toHttpEffect(EnvironmentWakeRpcs).pipe(
  Effect.provide(RpcSerialization.layerNdjson),
);
