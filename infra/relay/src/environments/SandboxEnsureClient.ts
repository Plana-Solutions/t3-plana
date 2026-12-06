import {
  type EnvironmentWakeRpcs,
  type SandboxEnsureRequest,
  type SandboxEnsureResult,
  type SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

const SandboxEnsureClientErrorReason = Schema.Literals([
  "lookup_failed",
  "create_failed",
  "wake_failed",
  "link_failed",
  "timed_out",
  "rpc_failed",
]);

export class SandboxEnsureError extends Schema.TaggedError<SandboxEnsureError>()(
  "SandboxEnsureError",
  {
    reason: SandboxEnsureClientErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Sandbox could not be ensured: ${this.reason}`;
  }
}

export type SandboxEnsureRpcClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof EnvironmentWakeRpcs>,
  RpcClientError.RpcClientError
>;

export interface SandboxEnsureRpcInvoker {
  readonly ensureSandbox: (
    request: SandboxEnsureRequest,
  ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
}

/**
 * Creates, wakes or re-links an account's own sandbox through the wake worker. Stock relays
 * use `layerNoop` and answer `unavailable`.
 */
export class SandboxEnsureClient extends Context.Service<
  SandboxEnsureClient,
  {
    readonly ensureSandbox: (
      request: SandboxEnsureRequest,
    ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureError>;
  }
>()("t3code-relay/environments/SandboxEnsureClient") {}

export const layerNoop = Layer.succeed(
  SandboxEnsureClient,
  SandboxEnsureClient.of({
    ensureSandbox: Effect.fn("SandboxEnsureClient.ensureSandbox")(() =>
      Effect.succeed({ status: "unavailable" as const }),
    ),
  }),
);

/** A first call creates the sandbox and waits for its device code. */
const ENSURE_SANDBOX_RPC_TIMEOUT = Duration.seconds(60);

/**
 * Adapts a bound `EnvironmentWakeRpcs` RPC client into `SandboxEnsureClient`.
 */
export const layerRpc = (client: SandboxEnsureRpcInvoker) =>
  Layer.succeed(
    SandboxEnsureClient,
    SandboxEnsureClient.of({
      ensureSandbox: Effect.fn("SandboxEnsureClient.ensureSandbox")(function* (request) {
        return yield* client.ensureSandbox(request).pipe(
          Effect.timeoutOption(ENSURE_SANDBOX_RPC_TIMEOUT),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(new SandboxEnsureError({ reason: "timed_out" })),
              onSome: (result) => Effect.succeed(result),
            }),
          ),
          Effect.catchTags({
            SandboxEnsureRpcError: (cause) =>
              Effect.fail(new SandboxEnsureError({ reason: cause.reason, cause })),
            RpcClientError: (cause) =>
              Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
          }),
          // A rejected service-binding fetch surfaces as a defect, not as an RPC error.
          Effect.catchDefect((cause) =>
            Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
          ),
        );
      }),
    }),
  );
