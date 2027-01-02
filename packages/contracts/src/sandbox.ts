import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const EnvironmentWakeTarget = Schema.Struct({
  userId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
});
export type EnvironmentWakeTarget = typeof EnvironmentWakeTarget.Type;

export const SandboxEnsureRequest = Schema.Union([
  Schema.Struct({
    userId: TrimmedNonEmptyString,
    orgId: Schema.optionalKey(TrimmedNonEmptyString),
    linked: Schema.Literal(true),
  }),
  Schema.Struct({
    userId: TrimmedNonEmptyString,
    orgId: TrimmedNonEmptyString,
    linked: Schema.Literal(false),
    linkGrant: TrimmedNonEmptyString,
  }),
]);
export type SandboxEnsureRequest = typeof SandboxEnsureRequest.Type;

export const SandboxEnsureResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({ status: Schema.Literal("ready"), environmentId: EnvironmentId }),
  Schema.Struct({ status: Schema.Literal("starting"), environmentId: EnvironmentId }),
]);
export type SandboxEnsureResult = typeof SandboxEnsureResult.Type;

export const SandboxEnsureErrorReason = Schema.Literals([
  "ensure_failed",
  "link_failed",
  "restart_failed",
  "stop_failed",
  "delete_failed",
  "delete_pending",
  "keep_awake_failed",
  "backup_restore_failed",
]);
export type SandboxEnsureErrorReason = typeof SandboxEnsureErrorReason.Type;

export const SandboxBootFailureReason = Schema.Literals([
  "backup_credentials_failed",
  "backup_restore_failed",
  "server_crashed",
]);
export type SandboxBootFailureReason = typeof SandboxBootFailureReason.Type;

// Only populated while the provisioner is enrolling the sandbox. Never replicated with T3 state.
export const SANDBOX_ENROLLMENT_DIR = "/run/t3-enrollment";
export const SANDBOX_ENROLLMENT_GRANT = `${SANDBOX_ENROLLMENT_DIR}/grant`;
export const SANDBOX_BOOT_STATUS_PATH = "/tmp/t3-sandbox-boot.json";

export const SandboxBootPhase = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("restoring"), updatedAtMs: Schema.Number }),
  Schema.Struct({ phase: Schema.Literal("starting"), updatedAtMs: Schema.Number }),
  Schema.Struct({ phase: Schema.Literal("serving"), updatedAtMs: Schema.Number }),
  Schema.Struct({
    phase: Schema.Literal("failed"),
    reason: SandboxBootFailureReason,
    detail: Schema.optionalKey(Schema.String),
    updatedAtMs: Schema.Number,
  }),
]);
export type SandboxBootPhase = typeof SandboxBootPhase.Type;

export const ProjectSlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,36}[a-z0-9]$/),
).pipe(Schema.brand("ProjectSlug"));
export type ProjectSlug = typeof ProjectSlug.Type;

export const SandboxBackupCredentials = Schema.Struct({
  AccessKeyId: TrimmedNonEmptyString,
  SecretAccessKey: TrimmedNonEmptyString,
  Token: TrimmedNonEmptyString,
  Expiration: TrimmedNonEmptyString,
  Bucket: TrimmedNonEmptyString,
  Endpoint: TrimmedNonEmptyString,
  Prefix: TrimmedNonEmptyString,
});
export type SandboxBackupCredentials = typeof SandboxBackupCredentials.Type;

export class SandboxEnsureRpcError extends Schema.TaggedError<SandboxEnsureRpcError>()(
  "SandboxEnsureRpcError",
  { environmentId: Schema.String, reason: SandboxEnsureErrorReason },
) {
  override get message(): string {
    return `Sandbox request for environment '${this.environmentId}' failed: ${this.reason}`;
  }
}

export const SandboxAccountRequest = Schema.Struct({ userId: TrimmedNonEmptyString });
export type SandboxAccountRequest = typeof SandboxAccountRequest.Type;

export class EnvironmentWakeRpcs extends RpcGroup.make(
  Rpc.make("retainIdleTunnel", { payload: EnvironmentWakeTarget, success: Schema.Boolean }),
  Rpc.make("ensureSandbox", {
    payload: SandboxEnsureRequest,
    success: SandboxEnsureResult,
    error: SandboxEnsureRpcError,
  }),
  Rpc.make("restartSandbox", { payload: SandboxAccountRequest, error: SandboxEnsureRpcError }),
  Rpc.make("stopSandbox", { payload: SandboxAccountRequest, error: SandboxEnsureRpcError }),
  Rpc.make("deleteSandbox", { payload: SandboxAccountRequest, error: SandboxEnsureRpcError }),
  Rpc.make("keepSandboxAwake", { payload: SandboxAccountRequest, error: SandboxEnsureRpcError }),
  Rpc.make("probeBootPhase", {
    payload: SandboxAccountRequest,
    success: Schema.NullOr(SandboxBootPhase),
    error: SandboxEnsureRpcError,
  }),
) {}

export const sandboxReleasePath = "/v2/sandbox-releases";
export const shareChatPath = "/v1/internal/share-chat";
export const sandboxBackupCredentialsPath = "/v1/sandbox-backup-credentials";
export const projectFilesCredentialsPaths = {
  projects: "/v1/project-files/r2-credentials",
  files: "/v1/project-files/files/r2-credentials",
  outputs: "/v1/project-files/outputs/r2-credentials",
  projectOutputs: (slug: string) => `/v1/project-files/${slug}/outputs/r2-credentials` as const,
} as const;
