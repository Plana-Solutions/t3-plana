import { makeEnvironmentHttpApiClient } from "@t3tools/client-runtime/rpc";
import type { SandboxBootPhase, SandboxEnsureResult } from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentConnector from "./EnvironmentConnector.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";

export type SandboxReadiness =
  | { readonly status: "ready" }
  | { readonly status: "starting" }
  | {
      readonly status: "failed";
      readonly reason: "wake_failed" | "timed_out" | "backup_restore_failed";
    };

export interface SandboxWakeTarget {
  readonly userId: string;
  readonly environmentId: string;
  readonly httpBaseUrl: string;
}

export type SandboxUnlinkedEnsureResult =
  | SandboxEnsureResult
  | { readonly status: "failed"; readonly reason: EnvironmentWakeClient.SandboxEnsureErrorReason };

export interface MembershipChange {
  readonly userId: string;
  readonly orgId: string;
  readonly removed: boolean;
  readonly signedAt: number;
  readonly memberId?: string | undefined;
}

// One lock per user's Durable Object orders removal after any in-flight Daytona mutation.
export const makeSandboxAccess = <R>(storage: {
  readonly liveMembership: (
    userId: string,
  ) => Effect.Effect<
    { id: string; organizationId: string; joinedAt: number } | undefined,
    never,
    R
  >;
  readonly read: Effect.Effect<MembershipChange | null | undefined, never, R>;
  readonly write: (change: MembershipChange) => Effect.Effect<void, never, R>;
}) => {
  const exclusive = Semaphore.makeUnsafe(1).withPermits(1);
  return {
    canJoin: (orgId: string) =>
      exclusive(storage.read.pipe(Effect.map((previous) => !previous || previous.orgId === orgId))),
    whenActive: <A>(
      call: Effect.Effect<A, EnvironmentWakeClient.SandboxEnsureError>,
      orgId?: string,
    ) =>
      exclusive(
        Effect.gen(function* () {
          const previous = yield* storage.read;
          if (previous?.removed) {
            // Removal starts before the old membership row disappears. Only a new row may recover
            // a missed invitation, and only while relinking to the same organization.
            const live =
              orgId === previous.orgId ? yield* storage.liveMembership(previous.userId) : undefined;
            const joined = live && Math.floor(live.joinedAt / 1000);
            if (
              !live ||
              live.organizationId !== previous.orgId ||
              joined === undefined ||
              joined < previous.signedAt ||
              live.id === previous.memberId ||
              (!previous.memberId && joined === previous.signedAt)
            ) {
              return yield* new EnvironmentWakeClient.SandboxEnsureError({
                reason: "org_required",
              });
            }
            yield* storage.write({
              ...previous,
              removed: false,
              memberId: live.id,
              signedAt: joined,
            });
          }
          return yield* call;
        }),
      ),
    changeMembership: (
      change: MembershipChange,
      stop: Effect.Effect<void, EnvironmentWakeClient.SandboxEnsureError, R>,
    ) =>
      exclusive(
        Effect.gen(function* () {
          const previous = yield* storage.read;
          // A replayed invite cannot reopen a removed sandbox or transfer it to another company.
          if (
            previous &&
            (previous.orgId !== change.orgId ||
              previous.signedAt > change.signedAt ||
              (previous.removed && !change.removed && previous.signedAt === change.signedAt))
          )
            return false;
          yield* storage.write(change);
          return change.removed ? yield* Effect.isSuccess(stop) : true;
        }),
      ),
  };
};

export class SandboxWake extends Context.Service<
  SandboxWake,
  {
    readonly awaitReady: (
      target: SandboxWakeTarget,
      wait: Duration.Duration,
    ) => Effect.Effect<SandboxReadiness>;
    readonly ensureUnlinked: (request: {
      readonly userId: string;
      readonly orgId: string;
      readonly linkGrant: string;
    }) => Effect.Effect<SandboxEnsureResult, EnvironmentWakeClient.SandboxEnsureError>;
    readonly canJoin: (userId: string, orgId: string) => Effect.Effect<boolean | null>;
    readonly changeMembership: (change: MembershipChange) => Effect.Effect<boolean>;
    readonly setSelectedOrgId?: (userId: string, orgId: string) => Effect.Effect<void>;
    readonly clear: (userId: string) => Effect.Effect<void>;
  }
>()("t3code-relay/environments/SandboxWake") {}

// Stay below RELAY_REQUEST_DEADLINE_MS (9 s) and the client's 10 s HTTP timeout so the
// structured waking/504 response and token minting always beat outer request aborts.
const CONNECT_WAKE_WAIT = Duration.seconds(7);

export const beforeConnect = Effect.fn("relay.sandbox_wake.before_connect")(function* (
  wake: SandboxWake["Service"],
  target: SandboxWakeTarget,
) {
  if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return;
  const readiness = yield* wake.awaitReady(target, CONNECT_WAKE_WAIT);
  yield* Effect.annotateCurrentSpan({ "relay.sandbox_wake.status": readiness.status });
  if (
    readiness.status === "failed" &&
    (readiness.reason === "wake_failed" || readiness.reason === "backup_restore_failed")
  ) {
    return yield* new EnvironmentConnector.EnvironmentMintRequestFailed({
      environmentId: target.environmentId,
      operation: "connect",
      cause: readiness,
      endpointFailure: "tunnel_down",
    });
  }
  if (readiness.status !== "ready") {
    return yield* new EnvironmentConnector.EnvironmentMintRequestTimedOut({
      environmentId: target.environmentId,
      timeoutMs: Duration.toMillis(CONNECT_WAKE_WAIT),
    });
  }
});

export const layerNoop = Layer.succeed(
  SandboxWake,
  SandboxWake.of({
    awaitReady: Effect.fn("SandboxWake.awaitReady")(() =>
      Effect.succeed<SandboxReadiness>({ status: "ready" }),
    ),
    ensureUnlinked: Effect.fn("SandboxWake.ensureUnlinked")(() =>
      Effect.succeed<SandboxEnsureResult>({ status: "unavailable" }),
    ),
    canJoin: Effect.fn("SandboxWake.canJoin")(() => Effect.succeed(null)),
    changeMembership: Effect.fn("SandboxWake.changeMembership")(({ removed }) =>
      Effect.succeed(!removed),
    ),
    setSelectedOrgId: Effect.fn("SandboxWake.setSelectedOrgId")(() => Effect.void),
    clear: Effect.fn("SandboxWake.clear")(() => Effect.void),
  }),
);

export class SandboxWakeStepFailed extends Schema.TaggedError<SandboxWakeStepFailed>()(
  "SandboxWakeStepFailed",
  { step: Schema.Literals(["run", "restart"]), cause: Schema.Defect() },
) {}

export type SandboxServerProbe = "ready" | "not_ready" | "mismatch";

export interface SandboxWakeOperations<R> {
  readonly run: (userId: string) => Effect.Effect<void, SandboxWakeStepFailed, R>;
  readonly ensureUnlinked: (
    userId: string,
    orgId: string,
    linkGrant: string,
  ) => Effect.Effect<SandboxEnsureResult, EnvironmentWakeClient.SandboxEnsureError, R>;
  readonly restart: (userId: string) => Effect.Effect<void, SandboxWakeStepFailed, R>;
  readonly serverAnswers: (
    target: SandboxWakeTarget,
  ) => Effect.Effect<SandboxServerProbe, never, R>;
  readonly probeBootPhase?: (userId: string) => Effect.Effect<SandboxBootPhase | null, never, R>;
  readonly restartAttemptedAt: {
    readonly get: Effect.Effect<number | undefined, never, R>;
    readonly set: (atMillis: number | undefined) => Effect.Effect<void, never, R>;
  };
  readonly background: (effect: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>;
}

export const SERVER_ANSWER_TIMEOUT = Duration.seconds(30);
export const RESTORE_WAIT_EXTENSION = Duration.seconds(60);
const RESTORE_HEARTBEAT_FRESHNESS_MS = 60_000;
export const RESTART_COOLDOWN = Duration.minutes(15);
const SERVER_PROBE_INTERVAL = Duration.millis(250);
const SERVER_PROBE_TIMEOUT = Duration.seconds(5);
const READY_KEPT = Duration.seconds(10);

const STARTING: SandboxReadiness = { status: "starting" };
const READY: SandboxReadiness = { status: "ready" };
const failed = (
  reason: "wake_failed" | "timed_out" | "backup_restore_failed",
): SandboxReadiness => ({ status: "failed", reason });

const isTerminalBootFailure = (boot: SandboxBootPhase | null | undefined) =>
  boot?.phase === "failed" &&
  (boot.reason === "backup_restore_failed" || boot.reason === "backup_credentials_failed");

const isFreshRestore = (boot: SandboxBootPhase | null | undefined, nowMs: number) =>
  boot?.phase === "restoring" && nowMs - boot.updatedAtMs < RESTORE_HEARTBEAT_FRESHNESS_MS;

export const makeSandboxWaker = <R>(operations: SandboxWakeOperations<R>) => {
  let inflight: Deferred.Deferred<SandboxReadiness> | undefined;
  let inflightUnlinked: Deferred.Deferred<SandboxUnlinkedEnsureResult> | undefined;
  let readyCache: { readonly httpBaseUrl: string; readonly untilMillis: number } | undefined;

  const probeServer = Effect.fnUntraced(function* (
    target: SandboxWakeTarget,
    clearRestart: boolean,
    timeout: Duration.Duration = SERVER_ANSWER_TIMEOUT,
  ): Effect.fn.Return<SandboxReadiness | null, never, R> {
    const probe = yield* operations.serverAnswers(target).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(SERVER_PROBE_INTERVAL),
        until: (p) => p !== "not_ready",
      }),
      Effect.timeoutOption(timeout),
      Effect.map(Option.getOrElse((): SandboxServerProbe => "not_ready")),
    );
    if (probe === "ready") {
      if (clearRestart) yield* operations.restartAttemptedAt.set(undefined);
      return READY;
    }
    if (probe === "mismatch") {
      yield* Effect.logWarning("Sandbox endpoint answered for a different environment", {
        environmentId: target.environmentId,
      });
      return failed("wake_failed");
    }
    return null;
  });

  const wake = Effect.fnUntraced(function* (target: SandboxWakeTarget) {
    const lastRestartAt = yield* operations.restartAttemptedAt.get;
    const ran = yield* Effect.result(operations.run(target.userId));
    if (Result.isFailure(ran)) {
      yield* Effect.logWarning("Sandbox wake failed", { cause: ran.failure.cause });
      return failed("wake_failed");
    }
    const initial = yield* probeServer(target, lastRestartAt !== undefined);
    if (initial !== null) return initial;

    if (operations.probeBootPhase) {
      const boot = yield* operations.probeBootPhase(target.userId);
      if (isTerminalBootFailure(boot)) {
        yield* Effect.logWarning("Sandbox boot reported terminal backup failure", {
          reason: boot?.phase === "failed" ? boot.reason : undefined,
          detail: boot?.phase === "failed" ? boot.detail : undefined,
        });
        return failed("backup_restore_failed");
      }
      if (isFreshRestore(boot, yield* Clock.currentTimeMillis)) {
        // Never reboot mid-restore: extend wait budget while restore is heartbeating.
        const afterRestore = yield* probeServer(
          target,
          lastRestartAt !== undefined,
          RESTORE_WAIT_EXTENSION,
        );
        if (afterRestore !== null) return afterRestore;
        const post = yield* operations.probeBootPhase(target.userId);
        if (isTerminalBootFailure(post)) return failed("backup_restore_failed");
        if (isFreshRestore(post, yield* Clock.currentTimeMillis)) return failed("timed_out");
      }
    }

    const now = yield* Clock.currentTimeMillis;
    if (lastRestartAt !== undefined && now - lastRestartAt < Duration.toMillis(RESTART_COOLDOWN)) {
      return failed("timed_out");
    }
    yield* Effect.logWarning("Sandbox server did not answer; restarting the sandbox");
    yield* operations.restartAttemptedAt.set(now);
    const restarted = yield* Effect.result(operations.restart(target.userId));
    if (Result.isFailure(restarted)) {
      yield* Effect.logWarning("Sandbox restart failed", { cause: restarted.failure.cause });
      yield* operations.restartAttemptedAt.set(undefined);
      return failed("wake_failed");
    }
    return (yield* probeServer(target, true)) ?? failed("timed_out");
  });

  const launchSingleFlight = <A>(
    slot: {
      get: () => Deferred.Deferred<A> | undefined;
      set: (d: Deferred.Deferred<A> | undefined) => void;
    },
    fallback: A,
    crashMessage: string,
    run: Effect.Effect<A, never, R>,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const started = Deferred.makeUnsafe<A>();
        slot.set(started);
        const release = Effect.sync(() => {
          if (slot.get() === started) slot.set(undefined);
        });
        yield* Effect.suspend(() =>
          operations.background(
            run.pipe(
              Effect.catchCause((cause) =>
                Effect.logError(crashMessage, { cause }).pipe(Effect.as(fallback)),
              ),
              Effect.tap(() => release),
              Effect.flatMap((result) => Deferred.succeed(started, result)),
              Effect.ensuring(release),
              Effect.asVoid,
            ),
          ),
        ).pipe(
          Effect.onExit((exit) =>
            exit._tag === "Failure"
              ? release.pipe(Effect.andThen(Deferred.succeed(started, fallback)))
              : Effect.void,
          ),
        );
        return started;
      }),
    );

  const wakeSlot = {
    get: () => inflight,
    set: (d: Deferred.Deferred<SandboxReadiness> | undefined) => {
      inflight = d;
    },
  };
  const unlinkedSlot = {
    get: () => inflightUnlinked,
    set: (d: Deferred.Deferred<SandboxUnlinkedEnsureResult> | undefined) => {
      inflightUnlinked = d;
    },
  };

  const waitForServer = Effect.fnUntraced(function* (target: SandboxWakeTarget) {
    if (inflightUnlinked) {
      const result = yield* Deferred.await(inflightUnlinked);
      if (result.status === "failed" || result.status === "unavailable")
        return failed("wake_failed");
    }
    if (
      readyCache &&
      readyCache.httpBaseUrl === target.httpBaseUrl &&
      (yield* Clock.currentTimeMillis) < readyCache.untilMillis
    ) {
      return READY;
    }
    const wakeResult =
      inflight ??
      (yield* launchSingleFlight(
        wakeSlot,
        failed("wake_failed"),
        "Sandbox wake crashed",
        wake(target).pipe(
          Effect.tap((readiness) =>
            readiness.status === "ready"
              ? Clock.currentTimeMillis.pipe(
                  Effect.map((now) => {
                    readyCache = {
                      httpBaseUrl: target.httpBaseUrl,
                      untilMillis: now + Duration.toMillis(READY_KEPT),
                    };
                  }),
                )
              : Effect.void,
          ),
        ),
      ));
    return yield* Deferred.await(wakeResult);
  });

  return {
    awaitReady: (target: SandboxWakeTarget, wait: Duration.Duration) =>
      waitForServer(target).pipe(
        Effect.timeoutOption(wait),
        Effect.map(Option.getOrElse(() => STARTING)),
      ),
    ensureUnlinked: Effect.fnUntraced(function* (userId: string, orgId: string, linkGrant: string) {
      const ensureResult =
        inflightUnlinked ??
        (yield* Effect.sync(() => {
          readyCache = undefined;
        }).pipe(
          Effect.andThen(
            launchSingleFlight<SandboxUnlinkedEnsureResult>(
              unlinkedSlot,
              { status: "failed", reason: "ensure_failed" },
              "Unlinked sandbox ensure crashed",
              operations.ensureUnlinked(userId, orgId, linkGrant).pipe(
                Effect.catch((error) =>
                  Effect.succeed<SandboxUnlinkedEnsureResult>({
                    status: "failed",
                    reason: error.reason,
                  }),
                ),
              ),
            ),
          ),
        ));
      return yield* Deferred.await(ensureResult);
    }),
    clear: Effect.fnUntraced(function* () {
      readyCache = undefined;
      yield* operations.restartAttemptedAt.set(undefined);
    }),
  };
};

export const serverAnswers = (target: SandboxWakeTarget) =>
  makeEnvironmentHttpApiClient(target.httpBaseUrl).pipe(
    Effect.flatMap((client) => client.metadata.descriptor()),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.timeoutOption(SERVER_PROBE_TIMEOUT),
    Effect.map(
      Option.match({
        onNone: (): SandboxServerProbe => "not_ready",
        onSome: (d): SandboxServerProbe =>
          d.environmentId === target.environmentId ? "ready" : "mismatch",
      }),
    ),
    Effect.orElseSucceed((): SandboxServerProbe => "not_ready"),
  );
