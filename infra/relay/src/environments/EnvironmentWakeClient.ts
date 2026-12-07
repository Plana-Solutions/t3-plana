import {
  EnvironmentWakeErrorReason,
  EnvironmentWakeOutcome,
  EnvironmentWakeRpcError,
  type EnvironmentWakeResult,
  type EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  type SandboxEnsureRequest,
  type SandboxEnsureResult,
  type SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import * as RelayTokens from "../auth/RelayTokens.ts";

export { EnvironmentWakeErrorReason, EnvironmentWakeOutcome };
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

export class SandboxEnsureError extends Schema.TaggedError<SandboxEnsureError>()(
  "SandboxEnsureError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Sandbox could not be ensured: ${this.reason}`;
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
  readonly ensureSandbox: (
    request: SandboxEnsureRequest,
  ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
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

/**
 * Creates, wakes or re-links an account's own sandbox through the same worker. Stock relays
 * answer `unavailable`.
 */
export class SandboxEnsureClient extends Context.Service<
  SandboxEnsureClient,
  {
    readonly ensureSandbox: (
      request: Omit<SandboxEnsureRequest, "linkToken">,
    ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureError>;
  }
>()("t3code-relay/environments/EnvironmentWakeClient/SandboxEnsureClient") {}

const layerWakeNoop = Layer.succeed(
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

export const layerNoop = Layer.merge(
  layerWakeNoop,
  Layer.succeed(
    SandboxEnsureClient,
    SandboxEnsureClient.of({
      ensureSandbox: Effect.fn("SandboxEnsureClient.ensureSandbox")(() =>
        Effect.succeed({ status: "unavailable" as const }),
      ),
    }),
  ),
);

const isEnvironmentWakeRpcError = Schema.is(EnvironmentWakeRpcError);

/** With the 10 s credential mint that follows, stays inside the client's 25 s connect deadline. */
const WAKE_RPC_TIMEOUT = Duration.seconds(14);

/** A first call creates the sandbox. */
const ENSURE_SANDBOX_RPC_TIMEOUT = Duration.seconds(60);

/**
 * Adapts a bound `EnvironmentWakeRpcs` RPC client (e.g. from
 * `Cloudflare.RpcWorker.bind(SandboxWakeWorker)`) into `EnvironmentWakeClient`.
 */
export const layerRpc = (client: EnvironmentWakeRpcInvoker) =>
  Layer.merge(
    Layer.effect(
      EnvironmentWakeClient,
      Effect.map(makeLinkTokenMinter, (mint) => makeWakeRpc(client, mint)),
    ),
    Layer.effect(
      SandboxEnsureClient,
      Effect.map(makeLinkTokenMinter, (mint) => makeSandboxEnsureRpc(client, mint)),
    ),
  );

// Minted fresh on every call, so a sandbox started by the call holds a token with its full TTL.
const makeLinkTokenMinter = Effect.gen(function* () {
  const relayTokens = yield* RelayTokens.RelayTokens;
  const random = yield* SecureRandom.SecureRandom;
  return Effect.fnUntraced(function* (userId: string) {
    const now = yield* DateTime.now;
    const jti = yield* random.uuidV4();
    return yield* relayTokens.issueSandboxLinkToken({
      userId,
      environmentId: sandboxEnvironmentIdForUser(userId),
      jti,
      issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
    });
  }, Effect.option);
});

type MintLinkToken = (userId: string) => Effect.Effect<Option.Option<string>>;

const makeWakeRpc = (client: EnvironmentWakeRpcInvoker, mintLinkToken: MintLinkToken) =>
  EnvironmentWakeClient.of({
    // Every connect asks the worker, and most environments are not sandboxes. A worker that
    // cannot be reached or stalls must not fail them, so the connect goes on without a wake.
    // Only the worker's own answer that a wake failed stops the connect.
    wake: Effect.fn("EnvironmentWakeClient.wake")(function* (target) {
      const skipWake = (error: string) =>
        Effect.logWarning("Environment wake RPC unavailable; connecting without a wake", {
          environmentId: target.environmentId,
          error,
        }).pipe(Effect.as({ outcome: "noop" as const }));
      // Only the account's own sandbox gets one. Without it a restarted server cannot link.
      const linkToken =
        target.environmentId === sandboxEnvironmentIdForUser(target.userId)
          ? yield* mintLinkToken(target.userId)
          : Option.none<string>();
      const wakeTarget = Option.isSome(linkToken)
        ? { ...target, linkToken: linkToken.value }
        : target;
      return yield* client.wake(wakeTarget).pipe(
        Effect.timeoutOption(WAKE_RPC_TIMEOUT),
        Effect.flatMap(
          Option.match({
            onNone: () => skipWake("timed out"),
            onSome: (result) => Effect.succeed(result),
          }),
        ),
        Effect.catch((error) =>
          isEnvironmentWakeRpcError(error)
            ? Effect.fail(
                new EnvironmentWakeError({
                  environmentId: target.environmentId,
                  reason: error.reason,
                  cause: error,
                }),
              )
            : skipWake(String(error)),
        ),
        // A rejected service-binding fetch surfaces as a defect, not as an RPC error.
        Effect.catchDefect((defect) => skipWake(String(defect))),
      );
    }),
    // Fail safe: skip tunnel reclamation on transient RPC errors or a stalled lookup rather than
    // deleting a live sandbox tunnel. The timeout keeps one stall from eating the reaper's budget.
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(function* (target) {
      return yield* client.retainIdleTunnel(target).pipe(
        Effect.timeout(Duration.seconds(2)),
        Effect.catch((error) =>
          Effect.logWarning("Environment wake RPC failed during idle-tunnel retention check", {
            environmentId: target.environmentId,
            error: String(error),
          }).pipe(Effect.as(true)),
        ),
      );
    }),
  });

const makeSandboxEnsureRpc = (client: EnvironmentWakeRpcInvoker, mintLinkToken: MintLinkToken) =>
  SandboxEnsureClient.of({
    ensureSandbox: Effect.fn("SandboxEnsureClient.ensureSandbox")(function* (request) {
      const linkToken = yield* mintLinkToken(request.userId);
      if (Option.isNone(linkToken)) {
        return yield* new SandboxEnsureError({ reason: "link_token_failed" });
      }
      return yield* client.ensureSandbox({ ...request, linkToken: linkToken.value }).pipe(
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
  });
