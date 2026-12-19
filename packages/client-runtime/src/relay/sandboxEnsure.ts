import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { RelayConnectionRegistration } from "../connection/catalog.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import {
  ConnectionTransientError,
  RelayConnectionTarget,
  type ConnectionAttemptError,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { translatableDetail } from "../errors/translatable.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "./managedRelay.ts";

export type SandboxEnsureState =
  | { readonly _tag: "idle" }
  | { readonly _tag: "provisioning"; readonly environmentId?: EnvironmentId }
  | { readonly _tag: "registered"; readonly environmentId: EnvironmentId }
  | { readonly _tag: "unavailable" }
  | { readonly _tag: "failed"; readonly error: ConnectionAttemptError };

export const IDLE_SANDBOX_ENSURE_STATE: SandboxEnsureState = { _tag: "idle" };

export class SandboxEnsure extends Context.Service<
  SandboxEnsure,
  {
    readonly state: SubscriptionRef.SubscriptionRef<SandboxEnsureState>;
    readonly ensure: Effect.Effect<void>;
    readonly retry: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/sandboxEnsure") {}

const MAX_SANDBOX_STARTING_POLLS = 15;
const SANDBOX_ENSURE_DEADLINE = "3 minutes";
const startingPolls = Schedule.spaced("4 seconds").pipe(
  Schedule.modifyDelay(({ attempt }) =>
    Effect.succeed(`${Math.min(4 * attempt, 12)} seconds` as const),
  ),
);

const timeoutError = () =>
  new ConnectionTransientError({
    reason: "sandbox-waking",
    hop: "relay",
    ...translatableDetail(msg("Workspace took too long to start.")),
  });

/** @public */
export const make = Effect.fn("SandboxEnsure.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const scope = yield* Effect.scope;

  const state = yield* SubscriptionRef.make<SandboxEnsureState>(IDLE_SANDBOX_ENSURE_STATE);
  const ensureLock = yield* Semaphore.make(1);
  const hasEnsured = yield* Ref.make(false);
  const activeRun = yield* FiberHandle.make<void, never>();

  const waitWhileOffline = Effect.gen(function* () {
    if ((yield* connectivity.status) !== "offline") return;
    yield* connectivity.changes.pipe(
      Stream.filter((status) => status === "online"),
      Stream.runHead,
      Effect.asVoid,
    );
  });

  const ensureOnce = Effect.gen(function* () {
    yield* waitWhileOffline;
    const clerkToken = yield* session.clerkToken;
    return yield* relay.ensureSandbox({ clerkToken }).pipe(Effect.mapError(mapManagedRelayError));
  });

  // The first attempt retries quickly; later polls of a starting sandbox back off harder.
  const ensureAttempt = Effect.gen(function* () {
    const { attempt } = yield* Schedule.CurrentMetadata;
    const result = yield* ensureOnce.pipe(
      Effect.retry(
        attempt === 0
          ? { schedule: Schedule.spaced("2 seconds"), times: 2 }
          : { schedule: Schedule.exponential("4 seconds", 1.5), times: 3 },
      ),
    );
    if (result.status === "starting") {
      yield* SubscriptionRef.set(state, {
        _tag: "provisioning",
        environmentId: result.environmentId,
      });
    }
    return result;
  });

  const registerSandbox = Effect.fn("SandboxEnsure.registerSandbox")(function* (
    environmentId: EnvironmentId,
    relayGeneration: number,
    forceRegister: boolean,
  ) {
    if ((yield* SubscriptionRef.get(registry.entries)).has(environmentId)) return;
    yield* registry
      .register(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({ environmentId, label: environmentId }),
        }),
        forceRegister ? undefined : { adopt: relayGeneration },
      )
      .pipe(
        Effect.mapError(
          () =>
            new ConnectionTransientError({
              reason: "sandbox-waking",
              hop: "relay",
              ...translatableDetail(msg("Could not register your workspace.")),
            }),
        ),
      );
  });

  const runEnsure = (force: boolean) =>
    ensureLock.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(hasEnsured, true);
        if (!force) {
          const current = yield* SubscriptionRef.get(state);
          if (current._tag === "registered" || current._tag === "unavailable") return;
        }

        const execute = Effect.gen(function* () {
          yield* waitWhileOffline;
          yield* session.clerkToken;
          const relayGeneration = yield* registry.relayGeneration;
          yield* SubscriptionRef.set(state, { _tag: "provisioning" });

          const result = yield* ensureAttempt.pipe(
            Effect.repeat({
              schedule: startingPolls,
              times: MAX_SANDBOX_STARTING_POLLS,
              while: (result) => result.status === "starting",
            }),
          );
          if (result.status === "starting") return yield* timeoutError();

          if (result.status === "unavailable") {
            yield* SubscriptionRef.set(state, { _tag: "unavailable" });
            return;
          }
          yield* registerSandbox(result.environmentId, relayGeneration, force);
          yield* SubscriptionRef.set(state, {
            _tag: "registered",
            environmentId: result.environmentId,
          });
        }).pipe(
          Effect.timeoutOption(SANDBOX_ENSURE_DEADLINE),
          Effect.flatMap((done) =>
            Option.isSome(done) ? Effect.void : Effect.fail(timeoutError()),
          ),
          Effect.catch((error) =>
            SubscriptionRef.set(
              state,
              error._tag === "ConnectionBlockedError" && error.reason === "authentication"
                ? IDLE_SANDBOX_ENSURE_STATE
                : { _tag: "failed", error },
            ),
          ),
        );

        const fiber = yield* FiberHandle.run(activeRun, execute);
        yield* Fiber.await(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
      }),
    );

  const ensure = runEnsure(false);
  const retry = runEnsure(true);

  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      reason === "credentials-changed"
        ? Effect.gen(function* () {
            yield* FiberHandle.clear(activeRun);
            yield* SubscriptionRef.set(state, IDLE_SANDBOX_ENSURE_STATE);
            if (yield* Ref.get(hasEnsured)) yield* ensure.pipe(Effect.forkIn(scope));
          })
        : Effect.void,
    ),
    Effect.forkScoped,
  );

  return SandboxEnsure.of({ state, ensure, retry });
});

export const layer = Layer.effect(SandboxEnsure, make());
