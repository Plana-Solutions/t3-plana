import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const EnvironmentWakeOutcome = Schema.Literals(["noop", "already_running", "woken"]);
export type EnvironmentWakeOutcome = typeof EnvironmentWakeOutcome.Type;

export const EnvironmentWakeErrorReason = Schema.Literals(["wake_failed", "wake_timed_out"]);
export type EnvironmentWakeErrorReason = typeof EnvironmentWakeErrorReason.Type;

export const EnvironmentWakeTarget = Schema.Struct({
  userId: TrimmedNonEmptyString,
  environmentId: TrimmedNonEmptyString,
});
export type EnvironmentWakeTarget = typeof EnvironmentWakeTarget.Type;

export const EnvironmentWakeResult = Schema.Struct({
  outcome: EnvironmentWakeOutcome,
});
export type EnvironmentWakeResult = typeof EnvironmentWakeResult.Type;

export class EnvironmentWakeRpcError extends Schema.TaggedError<EnvironmentWakeRpcError>()(
  "EnvironmentWakeRpcError",
  {
    environmentId: Schema.String,
    reason: EnvironmentWakeErrorReason,
    // Retained as optional on the wire for backwards compatibility with older workers.
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' wake failed: ${this.reason}`;
  }
}

const wakeEnvironmentRpc = Rpc.make("wake", {
  payload: EnvironmentWakeTarget,
  success: EnvironmentWakeResult,
  error: EnvironmentWakeRpcError,
});

const retainIdleTunnelRpc = Rpc.make("retainIdleTunnel", {
  payload: EnvironmentWakeTarget,
  success: Schema.Boolean,
});

export const SandboxEnsureRequest = Schema.Struct({
  userId: TrimmedNonEmptyString,
  /** Whether the relay holds an environment link for this account's sandbox environment. */
  linked: Schema.Boolean,
});
export type SandboxEnsureRequest = typeof SandboxEnsureRequest.Type;

/**
 * `unavailable`: this deployment creates no sandboxes. `needs_approval`: the sandbox waits for
 * the account to approve its T3 Connect device code at `verificationUri`. `starting`: the sandbox
 * needs no approval and its server is registering with the relay; ask again until `ready`.
 */
export const SandboxEnsureResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({ status: Schema.Literal("ready"), environmentId: EnvironmentId }),
  Schema.Struct({ status: Schema.Literal("starting"), environmentId: EnvironmentId }),
  Schema.Struct({
    status: Schema.Literal("needs_approval"),
    environmentId: EnvironmentId,
    verificationUri: TrimmedNonEmptyString,
    userCode: TrimmedNonEmptyString,
  }),
]);
export type SandboxEnsureResult = typeof SandboxEnsureResult.Type;

export const SandboxEnsureErrorReason = Schema.Literals([
  "lookup_failed",
  "create_failed",
  "wake_failed",
  "link_failed",
]);
export type SandboxEnsureErrorReason = typeof SandboxEnsureErrorReason.Type;

export class SandboxEnsureRpcError extends Schema.TaggedError<SandboxEnsureRpcError>()(
  "SandboxEnsureRpcError",
  {
    environmentId: Schema.String,
    reason: SandboxEnsureErrorReason,
    // Retained as optional on the wire for backwards compatibility with older workers.
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Sandbox for environment '${this.environmentId}' could not be ensured: ${this.reason}`;
  }
}

const ensureSandboxRpc = Rpc.make("ensureSandbox", {
  payload: SandboxEnsureRequest,
  success: SandboxEnsureResult,
  error: SandboxEnsureRpcError,
});

/**
 * Provider-agnostic Effect RPC contract for Worker-to-Worker wake, idle-tunnel retention and
 * sandbox provisioning calls (consumed over Cloudflare Service Bindings).
 */
export class EnvironmentWakeRpcs extends RpcGroup.make(
  wakeEnvironmentRpc,
  retainIdleTunnelRpc,
  ensureSandboxRpc,
) {}
