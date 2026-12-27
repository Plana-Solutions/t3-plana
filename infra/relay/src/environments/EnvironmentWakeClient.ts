import {
  type EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  type SandboxAccountRequest,
  type SandboxBootPhase,
  SandboxEnsureErrorReason as ContractSandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  type SandboxEnsureResult,
  type SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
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

export type EnvironmentWakeRpcClient = {
  readonly [R in RpcGroup.Rpcs<typeof EnvironmentWakeRpcs> as R["_tag"]]: (
    request: Rpc.Payload<R>,
  ) => Effect.Effect<Rpc.Success<R>, Rpc.Error<R> | RpcClientError.RpcClientError>;
};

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
      request: SandboxAccountRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly stopSandbox: (
      request: SandboxAccountRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly deleteSandbox: (
      request: SandboxAccountRequest,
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

export const makeRpc = (
  acquire: Effect.Effect<EnvironmentWakeRpcClient, never, Scope.Scope>,
): EnvironmentWakeClient["Service"] => {
  const callWorker = <A>(
    timeout: Duration.Input,
    call: (client: EnvironmentWakeRpcClient) => RpcCall<A>,
  ) =>
    acquire.pipe(
      Effect.flatMap(call),
      Effect.scoped,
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

  return EnvironmentWakeClient.of({
    // Fail safe: skip tunnel reclamation on transient RPC errors rather than deleting a live tunnel.
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(function* (target) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
      return yield* callWorker("2 seconds", (client) => client.retainIdleTunnel(target)).pipe(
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
      yield* callWorker("6 seconds", (client) =>
        client.keepSandboxAwake({ userId: target.userId }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not keep the sandbox awake", {
            environmentId: target.environmentId,
            reason: error.reason,
          }),
        ),
      );
    }),
    ensureSandbox: Effect.fn("EnvironmentWakeClient.ensureSandbox")((request) =>
      callWorker("60 seconds", (client) => client.ensureSandbox(request)),
    ),
    restartSandbox: Effect.fn("EnvironmentWakeClient.restartSandbox")((request) =>
      callWorker("45 seconds", (client) => client.restartSandbox(request)),
    ),
    stopSandbox: Effect.fn("EnvironmentWakeClient.stopSandbox")((request) =>
      callWorker("30 seconds", (client) => client.stopSandbox(request)),
    ),
    deleteSandbox: Effect.fn("EnvironmentWakeClient.deleteSandbox")((request) =>
      callWorker("45 seconds", (client) => client.deleteSandbox(request)),
    ),
    probeBootPhase: Effect.fn("EnvironmentWakeClient.probeBootPhase")((userId) =>
      callWorker("6 seconds", (client) => client.probeBootPhase({ userId })).pipe(
        Effect.orElseSucceed(() => null),
      ),
    ),
  });
};
