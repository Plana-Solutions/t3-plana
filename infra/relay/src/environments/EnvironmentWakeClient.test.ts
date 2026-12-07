import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { EnvironmentId } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as RelayConfiguration from "../Config.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import { EnvironmentWakeRpcError, SandboxEnsureRpcError } from "@t3tools/contracts/sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";

// Compile-time check: the exact RpcClient returned by `Cloudflare.RpcWorker.bind(...)` fits `layerRpc`.
const _assertRpcClientCompatible = (client: EnvironmentWakeClient.EnvironmentWakeRpcClient) =>
  EnvironmentWakeClient.layerRpc(client);
void _assertRpcClientCompatible;

const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  planaAuthIssuer: "https://auth.plana.test",
  planaAuthAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make(keyPair.privateKey),
  cloudMintPublicKey: keyPair.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});
const tokensLayer = Layer.mergeAll(
  RelayTokens.layer.pipe(
    Layer.provide(CloudMintSigner.layer),
    Layer.provide(RelayConfiguration.layer(config)),
    Layer.provide(NodeCryptoLayer.layerSignature),
  ),
  NodeCryptoLayer.layerSecureRandom,
);
const layerRpc = (client: EnvironmentWakeClient.EnvironmentWakeRpcInvoker) =>
  EnvironmentWakeClient.layerRpc(client).pipe(Layer.provide(tokensLayer));

describe("EnvironmentWakeClient.layerRpc", () => {
  it.effect(
    "hands the account's sandbox a link token bound to it, and no other environment",
    () => {
      const wakes: Array<EnvironmentWakeClient.EnvironmentWakeTarget> = [];
      const ensures: Array<string> = [];
      const client: EnvironmentWakeClient.EnvironmentWakeRpcInvoker = {
        wake: (target) => {
          wakes.push(target);
          return Effect.succeed({ outcome: "woken" });
        },
        retainIdleTunnel: () => Effect.succeed(true),
        ensureSandbox: (request) => {
          ensures.push(request.linkToken);
          return Effect.succeed({ status: "starting", environmentId: EnvironmentId.make("env-1") });
        },
      };
      return Effect.gen(function* () {
        const relayTokens = yield* RelayTokens.RelayTokens;
        const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;
        const sandboxEnvironmentId = sandboxEnvironmentIdForUser("user-1");
        yield* wakeClient.wake({ userId: "user-1", environmentId: sandboxEnvironmentId });
        yield* wakeClient.wake({ userId: "user-1", environmentId: "env-laptop" });
        const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
        yield* sandboxes.ensureSandbox({ userId: "user-1", linked: false });

        expect(wakes[1]?.linkToken).toBeUndefined();
        for (const token of [wakes[0]?.linkToken, ensures[0]]) {
          expect(token).toBeDefined();
          expect(yield* relayTokens.verifySandboxLinkToken({ token: token ?? "" })).toMatchObject({
            sub: "user-1",
            environmentId: sandboxEnvironmentId,
          });
        }
      }).pipe(Effect.provide(Layer.merge(layerRpc(client), tokensLayer)));
    },
  );

  it.effect("forwards outcomes, maps wake errors, skips an unreachable worker", () => {
    const rpcClient: EnvironmentWakeClient.EnvironmentWakeRpcInvoker = {
      wake: (target) => {
        if (target.environmentId === "env-timeout") {
          return Effect.fail(
            new EnvironmentWakeRpcError({
              environmentId: target.environmentId,
              reason: "wake_timed_out",
              detail: "timed out",
            }),
          );
        }
        if (target.environmentId === "env-rpc-down") {
          return Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "service binding unavailable",
                cause: new Error("service binding unavailable"),
              }),
            }),
          );
        }
        if (target.environmentId === "env-binding-rejects") {
          return Effect.die(new Error("service binding fetch rejected"));
        }
        return Effect.succeed({ outcome: "woken" });
      },
      retainIdleTunnel: (target) =>
        target.environmentId === "env-rpc-down"
          ? Effect.fail(
              new RpcClientError.RpcClientError({
                reason: new RpcClientError.RpcClientDefect({
                  message: "service binding unavailable",
                  cause: new Error("service binding unavailable"),
                }),
              }),
            )
          : Effect.succeed(target.environmentId === "env-sandbox"),
      ensureSandbox: (request) =>
        request.userId === "user-create-fails"
          ? Effect.fail(
              new SandboxEnsureRpcError({
                environmentId: "env-1",
                reason: "create_failed",
                detail: "quota",
              }),
            )
          : request.userId === "user-binding-rejects"
            ? Effect.die(new Error("service binding fetch rejected"))
            : Effect.succeed({ status: "ready", environmentId: EnvironmentId.make("env-1") }),
    };

    return Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;

      expect(yield* wakeClient.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
        outcome: "woken",
      });

      const timedOut = yield* Effect.result(
        wakeClient.wake({ userId: "user-1", environmentId: "env-timeout" }),
      );
      expect(Result.isFailure(timedOut)).toBe(true);
      if (Result.isFailure(timedOut)) {
        expect(timedOut.failure).toMatchObject({
          environmentId: "env-timeout",
          reason: "wake_timed_out",
        });
      }

      expect(yield* wakeClient.wake({ userId: "user-1", environmentId: "env-rpc-down" })).toEqual({
        outcome: "noop",
      });
      expect(
        yield* wakeClient.wake({ userId: "user-1", environmentId: "env-binding-rejects" }),
      ).toEqual({ outcome: "noop" });

      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-sandbox" }),
      ).toBe(true);
      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
      ).toBe(false);
      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-rpc-down" }),
      ).toBe(true);

      const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
      expect(yield* sandboxes.ensureSandbox({ userId: "user-1", linked: true })).toEqual({
        status: "ready",
        environmentId: "env-1",
      });
      for (const [userId, reason] of [
        ["user-create-fails", "create_failed"],
        ["user-binding-rejects", "rpc_failed"],
      ] as const) {
        const failed = yield* Effect.result(sandboxes.ensureSandbox({ userId, linked: false }));
        expect(Result.isFailure(failed) && failed.failure.reason).toBe(reason);
      }
    }).pipe(Effect.provide(layerRpc(rpcClient)));
  });

  it.effect("answers unavailable on a relay without a wake worker", () =>
    Effect.gen(function* () {
      const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
      expect(yield* sandboxes.ensureSandbox({ userId: "user-1", linked: false })).toEqual({
        status: "unavailable",
      });
    }).pipe(Effect.provide(EnvironmentWakeClient.layerNoop)),
  );

  it.effect("fails an ensure that outlasts its deadline", () =>
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
        const ensure = yield* Effect.forkChild(
          Effect.result(sandboxes.ensureSandbox({ userId: "user-1", linked: false })),
        );
        // The link token is signed first; the deadline runs from the RPC call.
        yield* Deferred.await(called);
        yield* TestClock.adjust("60 seconds");
        const result = yield* Fiber.join(ensure);
        expect(Result.isFailure(result) && result.failure.reason).toBe("timed_out");
      }).pipe(
        Effect.provide(
          layerRpc({
            wake: () => Effect.never,
            retainIdleTunnel: () => Effect.never,
            ensureSandbox: () =>
              Deferred.succeed(called, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        ),
      );
    }),
  );

  it.effect("connects without a wake when the wake RPC stalls", () =>
    Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const wake = yield* Effect.forkChild(
        wakeClient.wake({ userId: "user-1", environmentId: "env-stalled" }),
      );
      yield* TestClock.adjust("14 seconds");
      expect(yield* Fiber.join(wake)).toEqual({ outcome: "noop" });
    }).pipe(
      Effect.provide(
        layerRpc({
          wake: () => Effect.never,
          retainIdleTunnel: () => Effect.never,
          ensureSandbox: () => Effect.never,
        }),
      ),
    ),
  );

  it.effect("retains the tunnel when the retention lookup stalls", () =>
    Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const retained = yield* Effect.forkChild(
        wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-stalled" }),
      );
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(retained)).toBe(true);
    }).pipe(
      Effect.provide(
        layerRpc({
          wake: () => Effect.never,
          retainIdleTunnel: () => Effect.never,
          ensureSandbox: () => Effect.never,
        }),
      ),
    ),
  );
});
