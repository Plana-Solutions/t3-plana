import {
  type EnvironmentWakeTarget,
  type SandboxAccountRequest,
  type SandboxBootPhase,
  type SandboxDeleteRequest,
  SandboxEnsureErrorReason as ContractSandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  type SandboxEnsureResult,
  type SandboxEnsureRpcError,
  type SandboxKeepAwakeRequest,
  type SandboxRestartRequest,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";

export type { EnvironmentWakeTarget };

export const SandboxEnsureErrorReason = Schema.Literals([
  ...ContractSandboxEnsureErrorReason.literals,
  "timed_out",
  "rpc_failed",
  "wake_failed",
  "deletion_lookup_failed",
  "org_required",
]);
export type SandboxEnsureErrorReason = typeof SandboxEnsureErrorReason.Type;

export class SandboxEnsureError extends Schema.TaggedError<SandboxEnsureError>()(
  "SandboxEnsureError",
  { reason: SandboxEnsureErrorReason, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Sandbox could not be ensured: ${this.reason}`;
  }
}

type RpcCall<A> = Effect.Effect<A, SandboxEnsureRpcError | RpcClientError.RpcClientError>;

export interface EnvironmentWakeRpcClient {
  readonly retainIdleTunnel: (
    target: EnvironmentWakeTarget,
  ) => Effect.Effect<boolean, RpcClientError.RpcClientError>;
  readonly keepSandboxAwake: (request: SandboxKeepAwakeRequest) => RpcCall<void>;
  readonly ensureSandbox: (request: SandboxEnsureRequest) => RpcCall<SandboxEnsureResult>;
  readonly restartSandbox: (request: SandboxRestartRequest) => RpcCall<void>;
  readonly stopSandbox: (request: SandboxAccountRequest) => RpcCall<void>;
  readonly deleteSandbox: (request: SandboxDeleteRequest) => RpcCall<void>;
  readonly probeBootPhase?: (request: SandboxAccountRequest) => RpcCall<SandboxBootPhase | null>;
}

export class SandboxWakeBinding extends Context.Service<
  SandboxWakeBinding,
  Option.Option<EnvironmentWakeClient["Service"]>
>()("t3code-relay/environments/EnvironmentWakeClient/SandboxWakeBinding") {}

export class EnvironmentWakeClient extends Context.Service<
  EnvironmentWakeClient,
  {
    readonly retainIdleTunnel: (target: EnvironmentWakeTarget) => Effect.Effect<boolean>;
    readonly keepSandboxAwake: (target: EnvironmentWakeTarget) => Effect.Effect<void>;
    readonly ensureSandbox: (
      request: SandboxEnsureRequest,
    ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureError>;
    readonly restartSandbox: (
      request: SandboxRestartRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly stopSandbox: (
      request: SandboxAccountRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly deleteSandbox: (
      request: SandboxDeleteRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly probeBootPhase: (userId: string) => Effect.Effect<SandboxBootPhase | null>;
  }
>()("t3code-relay/environments/EnvironmentWakeClient") {}

export const layerNoop = Layer.succeed(
  EnvironmentWakeClient,
  EnvironmentWakeClient.of({
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(() =>
      Effect.succeed(false),
    ),
    keepSandboxAwake: Effect.fn("EnvironmentWakeClient.keepSandboxAwake")(() => Effect.void),
    ensureSandbox: Effect.fn("EnvironmentWakeClient.ensureSandbox")(() =>
      Effect.succeed({ status: "unavailable" as const }),
    ),
    restartSandbox: Effect.fn("EnvironmentWakeClient.restartSandbox")(() => Effect.void),
    stopSandbox: Effect.fn("EnvironmentWakeClient.stopSandbox")(() =>
      Effect.fail(new SandboxEnsureError({ reason: "stop_failed" })),
    ),
    deleteSandbox: Effect.fn("EnvironmentWakeClient.deleteSandbox")(() => Effect.void),
    probeBootPhase: Effect.fn("EnvironmentWakeClient.probeBootPhase")(() => Effect.succeed(null)),
  }),
);

const callWorker = <A>(call: RpcCall<A>, timeout: Duration.Input) =>
  call.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(new SandboxEnsureError({ reason: "timed_out" })),
    }),
    Effect.catchTags({
      SandboxEnsureRpcError: (cause) =>
        Effect.fail(new SandboxEnsureError({ reason: cause.reason, cause })),
      RpcClientError: (cause) =>
        Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
    }),
    // A rejected service-binding fetch surfaces as a defect, not an RPC error.
    Effect.catchDefect((cause) =>
      Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
    ),
  );

export const makeRpc = (client: EnvironmentWakeRpcClient): EnvironmentWakeClient["Service"] =>
  EnvironmentWakeClient.of({
    // Fail safe: skip tunnel reclamation on transient RPC errors rather than deleting a live tunnel.
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(function* (target) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
      return yield* callWorker(client.retainIdleTunnel(target), "2 seconds").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Environment wake RPC failed during idle-tunnel retention check", {
            environmentId: target.environmentId,
            reason: error.reason,
          }).pipe(Effect.as(true)),
        ),
      );
    }),
    keepSandboxAwake: Effect.fn("EnvironmentWakeClient.keepSandboxAwake")(function* (target) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return;
      yield* callWorker(client.keepSandboxAwake({ userId: target.userId }), "6 seconds").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not keep the sandbox awake", {
            environmentId: target.environmentId,
            reason: error.reason,
          }),
        ),
      );
    }),
    ensureSandbox: Effect.fn("EnvironmentWakeClient.ensureSandbox")(function* (request) {
      return yield* callWorker(client.ensureSandbox(request), "60 seconds");
    }),
    restartSandbox: Effect.fn("EnvironmentWakeClient.restartSandbox")(function* (request) {
      return yield* callWorker(client.restartSandbox(request), "45 seconds");
    }),
    stopSandbox: Effect.fn("EnvironmentWakeClient.stopSandbox")((request) =>
      callWorker(client.stopSandbox(request), "30 seconds"),
    ),
    deleteSandbox: Effect.fn("EnvironmentWakeClient.deleteSandbox")(function* (request) {
      return yield* callWorker(client.deleteSandbox(request), "45 seconds");
    }),
    probeBootPhase: Effect.fn("EnvironmentWakeClient.probeBootPhase")(function* (userId) {
      return client.probeBootPhase
        ? yield* callWorker(client.probeBootPhase({ userId }), "6 seconds").pipe(
            Effect.orElseSucceed(() => null),
          )
        : null;
    }),
  });

export const layerRpc = (client: EnvironmentWakeRpcClient) =>
  Layer.succeed(EnvironmentWakeClient, makeRpc(client));
