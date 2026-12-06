import {
  EnvironmentWakeErrorReason,
  type EnvironmentWakeRpcError,
  type EnvironmentWakeResult,
  type EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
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

export type { EnvironmentWakeResult, EnvironmentWakeTarget };

export class EnvironmentWakeError extends Schema.TaggedError<EnvironmentWakeError>()(
  "EnvironmentWakeError",
  {
    environmentId: Schema.String,
    reason: EnvironmentWakeErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' wake failed: ${this.reason}`;
  }
}

export type EnvironmentWakeRpcClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof EnvironmentWakeRpcs>,
  RpcClientError.RpcClientError
>;

export interface EnvironmentWakeRpcInvoker {
  readonly wake: (
    target: EnvironmentWakeTarget,
  ) => Effect.Effect<
    EnvironmentWakeResult,
    EnvironmentWakeRpcError | RpcClientError.RpcClientError
  >;
  readonly retainIdleTunnel: (
    target: EnvironmentWakeTarget,
  ) => Effect.Effect<boolean, RpcClientError.RpcClientError>;
}

/**
 * Provider-agnostic wake and idle-tunnel retention seam for environments backed
 * by pauseable runtimes. Stock user-machine relays use `layerNoop`; sandbox-enabled
 * relays bind an `EnvironmentWakeRpcs` worker via `layerRpc`.
 */
export class EnvironmentWakeClient extends Context.Service<
  EnvironmentWakeClient,
  {
    readonly wake: (
      target: EnvironmentWakeTarget,
    ) => Effect.Effect<EnvironmentWakeResult, EnvironmentWakeError>;
    /**
     * When true, `ManagedEndpointReaper` skips idle tunnel reclamation so a
     * paused environment keeps its Cloudflare Tunnel across pause/resume.
     */
    readonly retainIdleTunnel: (target: EnvironmentWakeTarget) => Effect.Effect<boolean>;
  }
>()("t3code-relay/environments/EnvironmentWakeClient") {}

export const layerNoop = Layer.succeed(
  EnvironmentWakeClient,
  EnvironmentWakeClient.of({
    wake: Effect.fn("EnvironmentWakeClient.wake")(() =>
      Effect.succeed({ outcome: "noop" as const }),
    ),
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(() =>
      Effect.succeed(false),
    ),
  }),
);

function boundedDefectTag(defect: unknown): string {
  if (typeof defect === "object" && defect !== null && "_tag" in defect) {
    return String(defect._tag);
  }
  if (defect instanceof Error && defect.name) {
    return defect.name;
  }
  return "UnknownDefect";
}

/** With the 10 s credential mint that follows, stays inside the client's 25 s connect deadline. */
const WAKE_RPC_TIMEOUT = Duration.seconds(14);
const RETAIN_IDLE_TUNNEL_RPC_TIMEOUT = Duration.seconds(2);

/**
 * Adapts a bound `EnvironmentWakeRpcs` RPC client into `EnvironmentWakeClient`.
 */
export const layerRpc = (client: EnvironmentWakeRpcInvoker) =>
  Layer.succeed(
    EnvironmentWakeClient,
    EnvironmentWakeClient.of({
      // Every connect asks the worker, and most environments are not sandboxes. A worker that
      // cannot be reached or stalls must not fail them, so the connect goes on without a wake.
      // Only the worker's own answer that a wake failed stops the connect.
      wake: Effect.fn("EnvironmentWakeClient.wake")(function* (target) {
        const skipWake = (reason: string) =>
          Effect.logWarning("Environment wake RPC unavailable; connecting without a wake", {
            environmentId: target.environmentId,
            reason,
          }).pipe(Effect.as({ outcome: "noop" as const }));
        return yield* client.wake(target).pipe(
          Effect.timeoutOption(WAKE_RPC_TIMEOUT),
          Effect.flatMap(
            Option.match({
              onNone: () => skipWake("timed_out"),
              onSome: (result) => Effect.succeed(result),
            }),
          ),
          Effect.catchTags({
            EnvironmentWakeRpcError: (error) =>
              Effect.fail(
                new EnvironmentWakeError({
                  environmentId: target.environmentId,
                  reason: error.reason,
                  cause: error,
                }),
              ),
            RpcClientError: (error) => skipWake(error.reason._tag),
          }),
          // A rejected service-binding fetch surfaces as a defect, not as an RPC error.
          Effect.catchDefect((defect) => skipWake(boundedDefectTag(defect))),
        );
      }),
      // Fail safe: skip tunnel reclamation on transient RPC errors, fetch defects, or a stalled
      // lookup rather than deleting a live sandbox tunnel. The timeout keeps one stall from
      // eating the reaper's budget.
      retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(function* (target) {
        const failSafeRetain = (reason: string) =>
          Effect.logWarning("Environment wake RPC failed during idle-tunnel retention check", {
            environmentId: target.environmentId,
            reason,
          }).pipe(Effect.as(true));
        return yield* client.retainIdleTunnel(target).pipe(
          Effect.timeoutOption(RETAIN_IDLE_TUNNEL_RPC_TIMEOUT),
          Effect.flatMap(
            Option.match({
              onNone: () => failSafeRetain("timed_out"),
              onSome: Effect.succeed,
            }),
          ),
          Effect.catchTags({
            RpcClientError: (error) => failSafeRetain(error.reason._tag),
          }),
          // A rejected service-binding fetch surfaces as a defect, not as an RPC error.
          Effect.catchDefect((defect) => failSafeRetain(boundedDefectTag(defect))),
        );
      }),
    }),
  );
