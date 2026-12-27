import type { EnvironmentId } from "@t3tools/contracts";
import type { SandboxEnsureResult } from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { NetworkStatus } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { createSandboxEnsureAtoms } from "../state/sandboxEnsure.ts";
import {
  EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
  RelayEnvironmentDiscovery,
  type RelayDiscoveredEnvironment,
} from "./discovery.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as SandboxEnsure from "./sandboxEnsure.ts";

const accountId = "account-1";
const environmentId = sandboxEnvironmentIdForUser(accountId);
const unlinked = { ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE, accountId, listed: true };
const linked = {
  ...unlinked,
  environments: new Map<string, RelayDiscoveredEnvironment>([
    [
      environmentId,
      {
        environment: {
          environmentId,
          label: "Plana",
          endpoint: {
            httpBaseUrl: "https://one.example.test",
            wsBaseUrl: "wss://one.example.test",
            providerKind: "cloudflare_tunnel",
          },
          linkedAt: "2026-06-01T00:00:00.000Z",
        },
        availability: "checking",
        status: Option.none(),
        error: Option.none(),
      },
    ],
  ]),
};

const makeHarness = Effect.fn("SandboxEnsureTest.makeHarness")(function* (
  ensure: (
    call: number,
  ) => Effect.Effect<SandboxEnsureResult, ManagedRelay.ManagedRelayClientError>,
) {
  const discovery = yield* SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map(),
  );
  const calls = yield* Ref.make(0);
  const registrations = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const service = yield* SandboxEnsure.make().pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ManagedRelay.ManagedRelayClient, {
          relayUrl: "https://relay.example.test",
          ensureSandbox: () => Ref.updateAndGet(calls, (n) => n + 1).pipe(Effect.flatMap(ensure)),
        }),
        Layer.mock(EnvironmentRegistry.EnvironmentRegistry, {
          entries,
          networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
          register: (registration) =>
            Ref.update(registrations, (ids) => [...ids, registration.target.environmentId]).pipe(
              Effect.as(true),
            ),
        }),
        Layer.mock(ClientCapabilities.CloudSession, {
          clerkToken: Effect.succeed("token"),
          identity: Effect.succeedSome({ accountId }),
        }),
        Layer.succeed(RelayEnvironmentDiscovery, {
          state: discovery,
          refresh: SubscriptionRef.set(discovery, linked),
        }),
      ),
    ),
  );
  const states = yield* Queue.unbounded<SandboxEnsure.SandboxEnsureState>();
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const atoms = createSandboxEnsureAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(SandboxEnsure.SandboxEnsure, service),
        Layer.succeed(Clock.Clock, yield* Clock.Clock),
      ),
    ),
  );
  const stop = registry.subscribe(
    atoms.stateValueAtom,
    (state) => Queue.offerUnsafe(states, state),
    { immediate: true },
  );
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  const next = Queue.take(states).pipe(Effect.map((state) => state._tag));
  expect(yield* next).toBe("idle");
  return { calls, registrations, next, retry: atoms.retry.run(registry, undefined), discovery };
});

describe("SandboxEnsure", () => {
  it.effect(
    "leaves a listed sandbox to discovery and restores a removed link only on explicit retry",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness(() => Effect.die("already linked"));
        yield* SubscriptionRef.set(h.discovery, linked);
        expect(yield* h.next).toBe("registered");
        expect(yield* Ref.get(h.calls)).toBe(0);
        expect(yield* Ref.get(h.registrations)).toEqual([]);
        yield* h.retry;
        expect(yield* Ref.get(h.registrations)).toEqual([environmentId]);
      }),
  );

  it.effect("polls for a missing sandbox and refreshes discovery for adoption", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness((call) =>
        Effect.succeed({ status: call < 3 ? "starting" : "ready", environmentId }),
      );
      yield* SubscriptionRef.set(h.discovery, unlinked);
      expect(yield* h.next).toBe("provisioning");
      yield* TestClock.adjust("4 seconds");
      expect(yield* Ref.get(h.calls)).toBe(2);
      yield* TestClock.adjust("8 seconds");
      expect(yield* h.next).toBe("registered");
      expect(yield* Ref.get(h.calls)).toBe(3);
      expect(yield* Ref.get(h.registrations)).toEqual([]);
      expect((yield* SubscriptionRef.get(h.discovery)).environments.has(environmentId)).toBe(true);
    }),
  );

  it.effect("fails with timeout on a hung ensure", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(() => Effect.never);
      yield* SubscriptionRef.set(h.discovery, unlinked);
      expect(yield* h.next).toBe("provisioning");
      yield* TestClock.adjust("3 minutes");
      expect(yield* h.next).toBe("failed");
    }),
  );

  it.effect(
    "cancels provisioning when discovery clears credentials, then waits for a new listing",
    () =>
      Effect.gen(function* () {
        const interrupted = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const h = yield* makeHarness((call) =>
          call === 1
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              )
            : Effect.succeed({ status: "unavailable" }),
        );
        yield* SubscriptionRef.set(h.discovery, unlinked);
        yield* Deferred.await(started);
        expect(yield* h.next).toBe("provisioning");
        yield* SubscriptionRef.set(h.discovery, EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
        yield* Deferred.await(interrupted);
        expect(yield* h.next).toBe("idle");
        yield* SubscriptionRef.set(h.discovery, { ...unlinked, offline: true });
        yield* TestClock.adjust("4 seconds");
        expect(yield* Ref.get(h.calls)).toBe(1);
        yield* SubscriptionRef.set(h.discovery, unlinked);
        expect(yield* h.next).toBe("provisioning");
        expect(yield* h.next).toBe("unavailable");
      }),
  );

  it.effect("surfaces relay errors after bounded attempts and recovers on explicit retry", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness((attempt) =>
        attempt > 3
          ? Effect.succeed({ status: "ready", environmentId })
          : Effect.fail(
              new ManagedRelay.ManagedRelayRequestFailedError({
                action: "prepare cloud workspace",
                cause: new Error("Relay returned 503."),
                status: 503,
              }),
            ),
      );
      yield* SubscriptionRef.set(h.discovery, unlinked);
      expect(yield* h.next).toBe("provisioning");
      yield* TestClock.adjust("4 seconds");
      expect(yield* h.next).toBe("failed");
      expect(yield* Ref.get(h.calls)).toBe(3);
      yield* h.retry;
      expect(yield* h.next).toBe("provisioning");
      expect(yield* h.next).toBe("registered");
    }),
  );
});
