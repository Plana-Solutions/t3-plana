import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { SandboxEnsureRpcError } from "@t3tools/contracts/sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as TestClock from "effect/testing/TestClock";

import * as SandboxEnsureClient from "./SandboxEnsureClient.ts";

// Compile-time check: a full `EnvironmentWakeRpcs` client fits `layerRpc`.
const _assertRpcClientCompatible = (client: SandboxEnsureClient.SandboxEnsureRpcClient) =>
  SandboxEnsureClient.layerRpc(client);
void _assertRpcClientCompatible;

describe("SandboxEnsureClient", () => {
  it.effect("forwards ensure results and maps RPC errors and fetch defects", () => {
    const rpcClient: SandboxEnsureClient.SandboxEnsureRpcInvoker = {
      ensureSandbox: (request) => {
        if (request.userId === "user-create-fails") {
          return Effect.fail(
            new SandboxEnsureRpcError({
              environmentId: "env-1",
              reason: "create_failed",
              detail: "quota",
            }),
          );
        }
        if (request.userId === "user-rpc-down") {
          return Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "service binding unavailable",
                cause: new Error("service binding unavailable"),
              }),
            }),
          );
        }
        if (request.userId === "user-binding-rejects") {
          return Effect.die(new Error("service binding fetch rejected"));
        }
        return Effect.succeed({ status: "ready", environmentId: EnvironmentId.make("env-1") });
      },
    };

    return Effect.gen(function* () {
      const sandboxes = yield* SandboxEnsureClient.SandboxEnsureClient;
      expect(yield* sandboxes.ensureSandbox({ userId: "user-1", linked: true })).toEqual({
        status: "ready",
        environmentId: "env-1",
      });
      for (const [userId, reason] of [
        ["user-create-fails", "create_failed"],
        ["user-rpc-down", "rpc_failed"],
        ["user-binding-rejects", "rpc_failed"],
      ] as const) {
        const failed = yield* Effect.result(sandboxes.ensureSandbox({ userId, linked: false }));
        expect(Result.isFailure(failed) && failed.failure.reason).toBe(reason);
      }
    }).pipe(Effect.provide(SandboxEnsureClient.layerRpc(rpcClient)));
  });

  it.effect("answers unavailable on a relay without a wake worker", () =>
    Effect.gen(function* () {
      const sandboxes = yield* SandboxEnsureClient.SandboxEnsureClient;
      expect(yield* sandboxes.ensureSandbox({ userId: "user-1", linked: false })).toEqual({
        status: "unavailable",
      });
    }).pipe(Effect.provide(SandboxEnsureClient.layerNoop)),
  );

  it.effect("fails an ensure that outlasts its deadline", () =>
    Effect.gen(function* () {
      const sandboxes = yield* SandboxEnsureClient.SandboxEnsureClient;
      const ensure = yield* Effect.forkChild(
        Effect.result(sandboxes.ensureSandbox({ userId: "user-1", linked: false })),
      );
      yield* TestClock.adjust("60 seconds");
      const result = yield* Fiber.join(ensure);
      expect(Result.isFailure(result) && result.failure.reason).toBe("timed_out");
    }).pipe(
      Effect.provide(
        SandboxEnsureClient.layerRpc({
          ensureSandbox: () => Effect.never,
        }),
      ),
    ),
  );
});
