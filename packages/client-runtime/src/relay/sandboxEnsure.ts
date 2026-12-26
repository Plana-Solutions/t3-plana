import type { EnvironmentId } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import { msg } from "gt-i18n";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { RelayConnectionRegistration } from "../connection/catalog.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import {
  ConnectionTransientError,
  RelayConnectionTarget,
  type ConnectionAttemptError,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { translatableDetail } from "../errors/translatable.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { RelayEnvironmentDiscovery } from "./discovery.ts";
import * as ManagedRelay from "./managedRelay.ts";

export type SandboxEnsureState =
  | { readonly _tag: "idle" }
  | { readonly _tag: "provisioning" }
  | { readonly _tag: "registered"; readonly environmentId: EnvironmentId }
  | { readonly _tag: "unavailable" }
  | { readonly _tag: "failed"; readonly error: ConnectionAttemptError };

export const IDLE_SANDBOX_ENSURE_STATE: SandboxEnsureState = { _tag: "idle" };

export class SandboxEnsure extends Context.Service<
  SandboxEnsure,
  {
    readonly state: Stream.Stream<SandboxEnsureState>;
    readonly retryLinked: Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/relay/sandboxEnsure") {}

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
  const discovery = yield* RelayEnvironmentDiscovery;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const scope = yield* Effect.scope;

  const ensureOnce = Effect.gen(function* () {
    const clerkToken = yield* session.clerkToken;
    return yield* relay.ensureSandbox({ clerkToken }).pipe(Effect.mapError(mapManagedRelayError));
  });

  // The first attempt retries quickly; later polls of a starting sandbox back off harder.
  const ensureAttempt = Effect.gen(function* () {
    const { attempt } = yield* Schedule.CurrentMetadata;
    return yield* ensureOnce.pipe(
      Effect.retry(
        attempt === 0
          ? { schedule: Schedule.spaced("2 seconds"), times: 2 }
          : { schedule: Schedule.exponential("4 seconds", 1.5), times: 3 },
      ),
    );
  });

  const provision = Effect.fn("SandboxEnsure.provision")(function* (environmentId: EnvironmentId) {
    const result = yield* ensureAttempt.pipe(
      Effect.repeat({ schedule: startingPolls, while: (result) => result.status === "starting" }),
      Effect.timeoutOrElse({
        duration: SANDBOX_ENSURE_DEADLINE,
        orElse: () => Effect.fail(timeoutError()),
      }),
    );
    if (result.status === "unavailable") return { _tag: "unavailable" } as const;

    // Adoption can unmount the empty screen before discovery finishes the other hosts' checks.
    const refresh = yield* discovery.refresh.pipe(Effect.forkIn(scope));
    yield* Fiber.join(refresh);
    if (!(yield* SubscriptionRef.get(discovery.state)).environments.has(environmentId)) {
      return yield* timeoutError();
    }
    return { _tag: "registered", environmentId } as const;
  });

  const state = SubscriptionRef.changes(discovery.state).pipe(
    // A refresh briefly clears the listing. Only a completed list can establish a missing link.
    Stream.filter((current) => !current.refreshing || current.listed),
    Stream.map((current) => {
      if (!current.accountId || !current.listed || current.offline || Option.isSome(current.error))
        return null;
      const environmentId = sandboxEnvironmentIdForUser(current.accountId);
      return { environmentId, linked: current.environments.has(environmentId) };
    }),
    Stream.changesWith((a, b) => a?.environmentId === b?.environmentId && a?.linked === b?.linked),
    Stream.switchMap((target): Stream.Stream<SandboxEnsureState> => {
      if (!target) return Stream.succeed(IDLE_SANDBOX_ENSURE_STATE);
      const { environmentId, linked } = target;
      if (linked) return Stream.succeed({ _tag: "registered", environmentId });
      return Stream.concat(
        Stream.succeed({ _tag: "provisioning" } as const),
        Stream.fromEffect(
          provision(environmentId).pipe(
            Effect.catch((error) =>
              Effect.succeed(
                error._tag === "ConnectionBlockedError" && error.reason === "authentication"
                  ? IDLE_SANDBOX_ENSURE_STATE
                  : { _tag: "failed" as const, error },
              ),
            ),
          ),
        ),
      );
    }),
  );

  // Explicit Retry can restore a link the user previously removed from this device.
  const retryLinked = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(discovery.state);
    const identity = yield* session.identity;
    if (!current.accountId || current.accountId !== Option.getOrUndefined(identity)?.accountId)
      return;
    const environmentId = sandboxEnvironmentIdForUser(current.accountId);
    const entry = current.environments.get(environmentId);
    if (!entry) return;
    if ((yield* SubscriptionRef.get(registry.entries)).has(environmentId))
      return yield* registry.retryNow(environmentId);
    yield* registry
      .register(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({ environmentId, label: entry.environment.label }),
        }),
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
  return SandboxEnsure.of({ state, retryLinked });
});

export const layer = Layer.effect(SandboxEnsure, make());
