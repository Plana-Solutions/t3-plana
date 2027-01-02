import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { type ManagedPolicyDocument, ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET } from "../cloud/config.ts";
import * as ManagedPolicy from "./ManagedPolicy.ts";
import { makeRemotePolicySource, type RemotePolicySourceOptions } from "./RemotePolicySource.ts";

const remotePolicyLayer = (
  fetch: typeof globalThis.fetch,
  options: Omit<RemotePolicySourceOptions, "url"> = {},
) =>
  ManagedPolicy.layerFromSource.pipe(
    Layer.provide(
      Layer.effect(
        ManagedPolicy.PolicySource,
        makeRemotePolicySource({ url: "https://policy.example/v1/orgs/acme/policy", ...options }),
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );

it.layer(NodeServices.layer)("ManagedPolicy live source", (it) => {
  it.effect("uses the running environment's relay credential and follows rotation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.make.pipe(Effect.provide(NodeCrypto.layer));
      const home = yield* fs.makeTempDirectoryScoped();
      const env = {
        T3CODE_HOME: home,
        T3CODE_DEV_MANAGED_POLICY_PATH: `${home}/absent.json`,
        T3CODE_ENVIRONMENT_ID: "sandbox",
        T3CODE_RELAY_URL: "https://relay.example",
      };
      const headers: Array<string | null> = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        headers.push(new Request(input, init).headers.get("authorization"));
        return Response.json({ schemaVersion: 1, organization: "Acme" });
      };
      const rotate = (token: string) =>
        secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode(token));
      yield* rotate("first");
      const policy = yield* ManagedPolicy.ManagedPolicy.pipe(
        Effect.provide(ManagedPolicy.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      );
      yield* rotate("second");
      yield* policy.reload;
      assert.deepEqual(headers, ["Bearer first", "Bearer second"]);

      const explicit = yield* ManagedPolicy.ManagedPolicy.pipe(
        Effect.provide(ManagedPolicy.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                ...env,
                T3CODE_POLICY_URL: "https://policy.example",
                T3CODE_POLICY_TOKEN: "static",
              },
            }),
          ),
        ),
      );
      yield* explicit.reload;
      assert.deepEqual(headers.slice(2), ["Bearer static", "Bearer static"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "relay-policy-" })),
    ),
  );

  it.effect("reloads live from a PolicySource and keeps last valid policy on error", () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<{
        readonly document: ManagedPolicyDocument | undefined;
        readonly fail?: boolean;
      }>({
        document: {
          schemaVersion: 1,
          organization: "Plana",
          ui: { shell: "plana", hidden: ["git"] },
        },
      });
      const triggerQueue = yield* Queue.unbounded<void>();
      const sourceLayer = Layer.succeed(
        ManagedPolicy.PolicySource,
        ManagedPolicy.PolicySource.of({
          read: Ref.get(stateRef).pipe(
            Effect.flatMap((state) =>
              state.fail
                ? Effect.fail(new ManagedPolicyFileError({ path: "/live", reason: "broken" }))
                : Effect.succeed({ path: "/live", document: state.document }),
            ),
          ),
          watch: Stream.fromQueue(triggerQueue),
        }),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });

        const changeQueue = yield* (yield* policy.subscribeChanges).pipe(
          Stream.toQueue({ capacity: 16 }),
        );
        yield* policy.watch;

        yield* Ref.set(stateRef, {
          document: {
            schemaVersion: 1,
            organization: "Plana",
            ui: { shell: "plana", hidden: ["git", "dev"] },
            clientSettings: { toolCallVisibility: { value: "zen", locked: true } },
          },
        });
        yield* Queue.offer(triggerQueue, undefined);
        const updated = yield* Queue.take(changeQueue);
        assert.deepEqual(updated.summary?.ui, { shell: "plana", hidden: ["git", "dev"] });
        assert.deepEqual(policy.summary?.clientSettings, {
          toolCallVisibility: { value: "zen", locked: true },
        });

        // A failing reload keeps the previous valid snapshot active.
        yield* Ref.set(stateRef, { document: undefined, fail: true });
        yield* Queue.offer(triggerQueue, undefined);
        yield* policy.reload.pipe(Effect.flip);
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git", "dev"] });

        // Changing startup-only limits during live reload keeps startup limits pinned while
        // still applying live settings and UI updates.
        yield* Ref.set(stateRef, {
          document: {
            schemaVersion: 1,
            organization: "Plana",
            ui: { shell: "default", hidden: [] },
            limits: { telemetry: false },
          },
        });
        const reloadedWithPinnedLimits = yield* policy.reload;
        assert.deepEqual(reloadedWithPinnedLimits.summary?.ui, { shell: "default", hidden: [] });
        assert.strictEqual(policy.summary?.limits, undefined);
      }).pipe(
        Effect.scoped,
        Effect.provide(ManagedPolicy.layerFromSource.pipe(Layer.provide(sourceLayer))),
      );
    }),
  );

  it.effect("removing a policy with startup limits clears live rules and keeps the limits", () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<ManagedPolicyDocument | undefined>({
        schemaVersion: 1,
        organization: "Plana",
        ui: { shell: "plana", hidden: ["git"] },
        clientSettings: { language: { value: "sv", locked: true } },
        limits: { telemetry: false },
      });
      const sourceLayer = Layer.succeed(
        ManagedPolicy.PolicySource,
        ManagedPolicy.PolicySource.of({
          read: Ref.get(stateRef).pipe(Effect.map((document) => ({ path: "/live", document }))),
        }),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        yield* Ref.set(stateRef, undefined);
        yield* policy.reload;
        assert.strictEqual(policy.summary?.ui, undefined);
        assert.strictEqual(policy.summary?.clientSettings, undefined);
        assert.deepEqual(policy.document?.limits, { telemetry: false });
      }).pipe(
        Effect.scoped,
        Effect.provide(ManagedPolicy.layerFromSource.pipe(Layer.provide(sourceLayer))),
      );
    }),
  );

  it.effect(
    "starts unmanaged on boot 404, reloads limits.providers and maxRuntimeMode live, and pins boot-only limits",
    () =>
      Effect.gen(function* () {
        let reply: "missing" | ManagedPolicyDocument = "missing";
        const fetchStub: typeof globalThis.fetch = async () => {
          if (reply === "missing") return new Response(null, { status: 404 });
          return Response.json(reply, { headers: { etag: '"v1"' } });
        };
        const remoteLayer = remotePolicyLayer(fetchStub);

        const policy = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(remoteLayer),
        );
        assert.strictEqual(policy.summary, undefined);

        // Recovering after a 404 boot applies live UI, settings, maxRuntimeMode, and providers,
        // while boot-only limits (like telemetry) remain pinned until restart.
        reply = {
          schemaVersion: 1,
          organization: "Acme",
          ui: { shell: "plana", hidden: ["git"] },
          clientSettings: { language: { value: "sv", locked: true } },
          limits: {
            telemetry: false,
            maxRuntimeMode: "approval-required",
            providers: {
              allowedDrivers: [ProviderDriverKind.make("claudeAgent")],
            },
          },
        };
        yield* policy.reload;
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.deepEqual(policy.summary?.clientSettings, {
          language: { value: "sv", locked: true },
        });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");
        assert.deepEqual(policy.summary?.limits?.providers?.allowedDrivers, [
          ProviderDriverKind.make("claudeAgent"),
        ]);
        assert.strictEqual(policy.document?.limits?.telemetry, undefined);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to persisted cache on boot outage and fails closed after bounded retries without cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const cachePath = `${dir}/managed-policy-cache.json`;

        // First boot outage without cache: retries boundedly and fails cleanly.
        let outageAttempts = 0;
        const failingLayer = remotePolicyLayer(
          async () => {
            outageAttempts += 1;
            return new Response("Bad gateway", { status: 502 });
          },
          { cachePath, bootRetries: 2, bootRetryDelay: 0 },
        );
        const bootError = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(failingLayer),
          Effect.flip,
        );
        assert.strictEqual(outageAttempts, 3);
        assert.include(bootError.reason, "HTTP 502");

        // Successful load persists the cache to disk.
        const initialDoc: ManagedPolicyDocument = {
          schemaVersion: 1,
          organization: "Acme",
          limits: {
            maxRuntimeMode: "auto-accept-edits",
            providers: { allowedDrivers: [ProviderDriverKind.make("claudeAgent")] },
          },
        };
        let rejectUpdate = false;
        const seedLayer = remotePolicyLayer(
          async () =>
            rejectUpdate
              ? Response.json(
                  {
                    ...initialDoc,
                    limits: {
                      providers: {
                        instances: {
                          claudeAgent: { locked: true, authMethod: "agent-platform" },
                        },
                      },
                    },
                  },
                  { headers: { etag: '"v2"' } },
                )
              : Response.json(initialDoc, { headers: { etag: '"v1"' } }),
          { cachePath, bootRetries: 1, bootRetryDelay: 0 },
        );
        const seeded = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(seedLayer),
        );
        assert.strictEqual(seeded.summary?.limits?.maxRuntimeMode, "auto-accept-edits");

        rejectUpdate = true;
        const invalid = yield* Effect.flip(seeded.reload);
        assert.include(invalid.reason, "no authMethod setting");

        const missing = async () => new Response(null, { status: 404 });
        const deferred = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(
            remotePolicyLayer(missing, { cachePath, bearerToken: Effect.succeed(null) }),
          ),
        );
        assert.strictEqual(deferred.summary?.limits?.maxRuntimeMode, "auto-accept-edits");
        const revoked = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(remotePolicyLayer(missing, { cachePath })),
          Effect.flip,
        );
        assert.strictEqual(revoked.reason, "HTTP 404");

        const unauthorized = async () => new Response(null, { status: 401 });
        const denied = yield* ManagedPolicy.ManagedPolicy.pipe(
          Effect.provide(
            remotePolicyLayer(unauthorized, { cachePath, enrollment: Effect.undefined }),
          ),
          Effect.flip,
        );
        assert.strictEqual(denied.reason, "HTTP 401");
        const enrolling = yield* ManagedPolicy.ManagedPolicy.pipe(
          Effect.provide(
            remotePolicyLayer(unauthorized, {
              cachePath,
              enrollment: Effect.succeed({
                schemaVersion: 1,
                organization: "Current policy",
              }),
            }),
          ),
        );
        assert.strictEqual(enrolling.summary?.organization, "Current policy");
        const rejectedReload = yield* Effect.flip(enrolling.reload);
        assert.strictEqual(rejectedReload.reason, "HTTP 401");
        // Subsequent boot during outage falls back to the persisted cache.
        const fallbackLayer = remotePolicyLayer(
          async () => {
            throw new TypeError("fetch failed");
          },
          { cachePath, bootRetries: 1, bootRetryDelay: 0 },
        );
        const recovered = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(fallbackLayer),
        );
        assert.strictEqual(recovered.summary?.organization, "Acme");
        assert.strictEqual(recovered.summary?.limits?.maxRuntimeMode, "auto-accept-edits");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the last valid remote policy active on a mid-run 404 or outage", () =>
    Effect.gen(function* () {
      let linked = true;
      let reply: "unreachable" | "missing" | ManagedPolicyDocument = {
        schemaVersion: 1,
        organization: "Acme",
        ui: { shell: "plana", hidden: ["git"] },
        clientSettings: { language: { value: "sv", locked: true } },
        limits: {
          maxRuntimeMode: "approval-required",
          providers: {
            allowedDrivers: [ProviderDriverKind.make("claudeAgent")],
          },
        },
      };
      const fetchStub: typeof globalThis.fetch = async () => {
        if (reply === "unreachable") throw new TypeError("fetch failed");
        if (reply === "missing") return new Response(null, { status: 404 });
        return Response.json(reply, { headers: { etag: '"v1"' } });
      };
      const remoteLayer = remotePolicyLayer(fetchStub, {
        bearerToken: Effect.sync(() => (linked ? undefined : null)),
      }).pipe(
        Layer.provide(Layer.succeed(HostProcess.Environment, { T3CODE_SANDBOX_UPDATES: "1" })),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");

        linked = false;
        yield* policy.reload.pipe(Effect.flip);
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");
        linked = true;

        // A mid-run 404 after a previously valid policy must fail as unavailable and keep
        // active locks, UI, and startup limits intact instead of dropping to unmanaged.
        reply = "missing";
        yield* policy.reload.pipe(Effect.flip);
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.deepEqual(policy.summary?.clientSettings, {
          language: { value: "sv", locked: true },
        });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");

        // A mid-run outage also preserves the last valid policy.
        reply = "unreachable";
        yield* policy.reload.pipe(Effect.flip);
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");
      }).pipe(Effect.provide(remoteLayer));
    }).pipe(Effect.scoped),
  );

  it.effect("serializes concurrent reload calls", () =>
    Effect.gen(function* () {
      const readCount = yield* Ref.make(0);
      const inFlight = yield* Ref.make(0);
      const maxInFlight = yield* Ref.make(0);
      const firstReloadStarted = yield* Deferred.make<void>();
      const releaseFirstReload = yield* Deferred.make<void>();

      const sourceLayer = Layer.succeed(
        ManagedPolicy.PolicySource,
        ManagedPolicy.PolicySource.of({
          read: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(readCount, (n) => n + 1);
            if (count === 1) {
              return {
                path: "/live",
                document: { schemaVersion: 1, organization: "Acme", ui: { hidden: [] } },
              };
            }
            const active = yield* Ref.updateAndGet(inFlight, (n) => n + 1);
            yield* Ref.update(maxInFlight, (max) => Math.max(max, active));
            if (count === 2) {
              yield* Deferred.succeed(firstReloadStarted, undefined);
              yield* Deferred.await(releaseFirstReload);
            }
            yield* Ref.update(inFlight, (n) => n - 1);
            return {
              path: "/live",
              document: {
                schemaVersion: 1,
                organization: "Acme",
                ui: { hidden: count === 2 ? ["git"] : ["git", "dev"] },
              },
            };
          }),
        }),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        const first = yield* Effect.forkChild(policy.reload);
        yield* Deferred.await(firstReloadStarted);
        const second = yield* Effect.forkChild(policy.reload);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseFirstReload, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        assert.strictEqual(yield* Ref.get(maxInFlight), 1);
        assert.deepEqual(policy.summary?.ui, { hidden: ["git", "dev"] });
      }).pipe(
        Effect.scoped,
        Effect.provide(ManagedPolicy.layerFromSource.pipe(Layer.provide(sourceLayer))),
      );
    }),
  );
});
