import { EnvironmentId } from "@t3tools/contracts";
import type { SandboxEnsureResult } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { ConnectionCatalogEntry, ConnectionRegistration } from "../connection/catalog.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { ConnectionBlockedError, type NetworkStatus } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as SandboxEnsure from "./sandboxEnsure.ts";

const SANDBOX_ENV_ID = EnvironmentId.make("sandbox-env-1");

const makeHarness = Effect.fn("SandboxEnsureTest.makeHarness")(function* (
  ensureHandler: (
    callIndex: number,
  ) => Effect.Effect<SandboxEnsureResult, ManagedRelay.ManagedRelayClientError>,
) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const clerkToken = yield* Ref.make<string | null>("clerk-token-1");
  const ensureCalls = yield* Ref.make(0);
  const registryEntries = yield* SubscriptionRef.make<
    ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
  >(new Map());
  const registeredCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly registration: ConnectionRegistration;
      readonly adopt: number | undefined;
    }>
  >([]);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();

  const layer = SandboxEnsure.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ManagedRelay.ManagedRelayClient, {
          relayUrl: "https://relay.example.test",
          ensureSandbox: () =>
            Ref.updateAndGet(ensureCalls, (n) => n + 1).pipe(Effect.flatMap(ensureHandler)),
        }),
        Layer.mock(EnvironmentRegistry.EnvironmentRegistry, {
          entries: registryEntries,
          networkStatus,
          relayGeneration: Effect.succeed(7),
          register: (registration, options?) =>
            Ref.update(registeredCalls, (calls) => [
              ...calls,
              { registration, adopt: options?.adopt },
            ]).pipe(Effect.as(true)),
        }),
        Layer.mock(ClientCapabilities.CloudSession, {
          clerkToken: Ref.get(clerkToken).pipe(
            Effect.filterOrFail(
              (token): token is string => token !== null,
              () =>
                new ConnectionBlockedError({
                  reason: "authentication",
                  detail: "Signed out.",
                }),
            ),
          ),
        }),
        Layer.mock(Connectivity.Connectivity, {
          status: SubscriptionRef.get(networkStatus),
          changes: SubscriptionRef.changes(networkStatus),
        }),
        Layer.mock(ConnectionWakeups.ConnectionWakeups, { changes: Stream.fromQueue(wakeups) }),
      ),
    ),
  );

  const emitWakeup = (reason: ConnectionWakeups.ConnectionWakeup) => Queue.offer(wakeups, reason);

  return {
    layer,
    networkStatus,
    clerkToken,
    ensureCalls,
    registeredCalls,
    emitWakeup,
  };
});

const waitForState = (
  state: SubscriptionRef.SubscriptionRef<SandboxEnsure.SandboxEnsureState>,
  tag: SandboxEnsure.SandboxEnsureState["_tag"],
) =>
  SubscriptionRef.changes(state).pipe(
    Stream.filter((current) => current._tag === tag),
    Stream.runHead,
  );

describe("SandboxEnsure", () => {
  it.effect(
    "polls while starting with backoff and registers directly into EnvironmentRegistry",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness((call) =>
          Effect.succeed(
            call < 3
              ? { status: "starting", environmentId: SANDBOX_ENV_ID }
              : { status: "ready", environmentId: SANDBOX_ENV_ID },
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* SandboxEnsure.SandboxEnsure;
          const fiber = yield* Effect.forkChild(service.ensure);

          yield* waitForState(service.state, "provisioning");
          yield* Effect.yieldNow;
          expect(yield* SubscriptionRef.get(service.state)).toEqual({ _tag: "provisioning" });

          // Poll 1 sleeps 4s, poll 2 sleeps 8s.
          yield* TestClock.adjust("4 seconds");
          expect(yield* SubscriptionRef.get(service.state)).toEqual({ _tag: "provisioning" });

          yield* TestClock.adjust("8 seconds");
          yield* Fiber.join(fiber);

          expect(yield* SubscriptionRef.get(service.state)).toEqual({
            _tag: "registered",
            environmentId: SANDBOX_ENV_ID,
          });
          expect(yield* Ref.get(harness.ensureCalls)).toBe(3);
          const registered = yield* Ref.get(harness.registeredCalls);
          expect(registered).toHaveLength(1);
          expect(registered[0]).toMatchObject({
            adopt: 7,
            registration: {
              _tag: "RelayConnectionRegistration",
              target: { environmentId: SANDBOX_ENV_ID },
            },
          });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("fails with timeout when the service-level deadline expires on a hung ensure", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => Effect.never);

      yield* Effect.gen(function* () {
        const service = yield* SandboxEnsure.SandboxEnsure;
        const fiber = yield* Effect.forkChild(service.ensure);

        yield* waitForState(service.state, "provisioning");
        yield* TestClock.adjust("3 minutes");
        yield* Fiber.join(fiber);

        const finalState = yield* SubscriptionRef.get(service.state);
        expect(finalState._tag).toBe("failed");
        if (finalState._tag === "failed") {
          expect(finalState.error._tag).toBe("ConnectionTransientError");
        }
        expect(yield* Ref.get(harness.registeredCalls)).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("cancels in-flight polls and resets state on credentials-changed", () =>
    Effect.gen(function* () {
      const firstCallStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness((call) =>
        Effect.gen(function* () {
          if (call === 1) {
            yield* Deferred.succeed(firstCallStarted, undefined);
            return { status: "starting", environmentId: SANDBOX_ENV_ID };
          }
          return { status: "ready", environmentId: SANDBOX_ENV_ID };
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* SandboxEnsure.SandboxEnsure;
        const fiber = yield* Effect.forkChild(service.ensure);

        yield* Deferred.await(firstCallStarted);
        yield* Effect.yieldNow;
        expect(yield* SubscriptionRef.get(service.state)).toEqual({ _tag: "provisioning" });

        // Sign out triggers credentials-changed, interrupting the sleeping poll and resetting to idle.
        yield* Ref.set(harness.clerkToken, null);
        yield* harness.emitWakeup("credentials-changed");
        yield* Fiber.join(fiber);
        yield* Effect.yieldNow;

        expect(yield* SubscriptionRef.get(service.state)).toEqual({ _tag: "idle" });
        expect(yield* Ref.get(harness.ensureCalls)).toBe(1);
        expect(yield* Ref.get(harness.registeredCalls)).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("settles to unavailable when the relay disables sandboxes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => Effect.succeed({ status: "unavailable" }));

      yield* Effect.gen(function* () {
        const service = yield* SandboxEnsure.SandboxEnsure;
        yield* service.ensure;

        expect(yield* SubscriptionRef.get(service.state)).toEqual({ _tag: "unavailable" });
        expect(yield* Ref.get(harness.registeredCalls)).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("surfaces failure after retries and recovers on explicit retry", () =>
    Effect.gen(function* () {
      const shouldFail = yield* Ref.make(true);
      const harness = yield* makeHarness(() =>
        Ref.get(shouldFail).pipe(
          Effect.flatMap((failing) =>
            failing
              ? Effect.fail(
                  new ManagedRelay.ManagedRelayRequestFailedError({
                    action: "prepare cloud workspace",
                    cause: new Error("Relay returned 503."),
                    status: 503,
                  }),
                )
              : Effect.succeed({ status: "ready", environmentId: SANDBOX_ENV_ID }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* SandboxEnsure.SandboxEnsure;
        const firstFiber = yield* Effect.forkChild(service.ensure);

        // Initial call + 2 retries spaced by 2s.
        yield* waitForState(service.state, "provisioning");
        yield* TestClock.adjust("2 seconds");
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(firstFiber);

        const failedState = yield* SubscriptionRef.get(service.state);
        expect(failedState._tag).toBe("failed");
        expect(yield* Ref.get(harness.ensureCalls)).toBe(3);

        yield* Ref.set(shouldFail, false);
        yield* service.retry;

        expect(yield* SubscriptionRef.get(service.state)).toEqual({
          _tag: "registered",
          environmentId: SANDBOX_ENV_ID,
        });
        expect(yield* Ref.get(harness.registeredCalls)).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("pauses polling while offline and resumes when connectivity returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((call) =>
        Effect.succeed(
          call === 1
            ? { status: "starting", environmentId: SANDBOX_ENV_ID }
            : { status: "ready", environmentId: SANDBOX_ENV_ID },
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* SandboxEnsure.SandboxEnsure;
        const fiber = yield* Effect.forkChild(service.ensure);

        yield* waitForState(service.state, "provisioning");
        yield* Effect.yieldNow;
        expect(yield* SubscriptionRef.get(service.state)).toEqual({ _tag: "provisioning" });

        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* TestClock.adjust("4 seconds");
        yield* Effect.yieldNow;
        // Still paused offline: second ensureSandbox call has not fired.
        expect(yield* Ref.get(harness.ensureCalls)).toBe(1);

        yield* SubscriptionRef.set(harness.networkStatus, "online");
        yield* Fiber.join(fiber);

        expect(yield* Ref.get(harness.ensureCalls)).toBe(2);
        expect(yield* SubscriptionRef.get(service.state)).toEqual({
          _tag: "registered",
          environmentId: SANDBOX_ENV_ID,
        });
        expect(yield* Ref.get(harness.registeredCalls)).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
