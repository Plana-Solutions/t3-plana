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
export const SandboxRestartRequest = SandboxAccountRequest;
export type SandboxRestartRequest = SandboxAccountRequest;
export const SandboxDeleteRequest = SandboxAccountRequest;
export type SandboxDeleteRequest = SandboxAccountRequest;
export const SandboxKeepAwakeRequest = SandboxAccountRequest;
export type SandboxKeepAwakeRequest = SandboxAccountRequest;

export class EnvironmentWakeRpcs extends RpcGroup.make(
  Rpc.make("retainIdleTunnel", { payload: EnvironmentWakeTarget, success: Schema.Boolean }),
  Rpc.make("ensureSandbox", {
    payload: SandboxEnsureRequest,
    success: SandboxEnsureResult,
    error: SandboxEnsureRpcError,
  }),
  Rpc.make("restartSandbox", { payload: SandboxRestartRequest, error: SandboxEnsureRpcError }),
  Rpc.make("stopSandbox", { payload: SandboxAccountRequest, error: SandboxEnsureRpcError }),
  Rpc.make("deleteSandbox", { payload: SandboxDeleteRequest, error: SandboxEnsureRpcError }),
  Rpc.make("keepSandboxAwake", { payload: SandboxKeepAwakeRequest, error: SandboxEnsureRpcError }),
  Rpc.make("probeBootPhase", {
    payload: SandboxAccountRequest,
    success: Schema.NullOr(SandboxBootPhase),
    error: SandboxEnsureRpcError,
  }),
) {}

export const tracePath = "/v1/internal/agent-traces";
export const shareChatPath = "/v1/internal/share-chat";
export const sandboxBackupCredentialsPath = "/v1/sandbox-backup-credentials";
export const projectFilesCredentialsPaths = {
  projects: "/v1/project-files/r2-credentials",
  files: "/v1/project-files/files/r2-credentials",
  outputs: "/v1/project-files/outputs/r2-credentials",
  projectOutputs: (slug: string) => `/v1/project-files/${slug}/outputs/r2-credentials` as const,
} as const;
export const traceBatchSize = 32;
// Only public driver names cross the sandbox boundary. A custom driver can be user-named.
export const TraceDriver = Schema.Literals([
  "claudeAgent",
  "codex",
  "antigravity",
  "cursor",
  "grok",
  "opencode",
  "kiro",
  "pi",
  "muse",
  "fx",
  "acpRegistry",
  "other",
]);
export type TraceDriver = typeof TraceDriver.Type;
export const TraceModel = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
);
const spanId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/));
const measure = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// Do not accept arbitrary tool names. MCP servers and user-defined tools can contain private names.
export const TraceTool = Schema.Literals([
  "executor.search",
  "executor.describe",
  "executor.call",
  "executor.execute",
  "executor.resume",
  "executor.skills",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "Bash",
  "Agent",
  "Task",
  "TodoWrite",
  "WebSearch",
  "WebFetch",
  "ToolSearch",
  "Skill",
  "AskUserQuestion",
  "ExitPlanMode",
  "EnterPlanMode",
  "apply_patch",
  "exec_command",
  "write_stdin",
  "update_plan",
  "view_image",
  "spawn_agent",
  "wait_agent",
  "request_user_input",
  "read",
  "edit",
  "write",
  "bash",
  "grep",
  "find",
  "ls",
]);
export const sandboxReleasePath = "/v2/sandbox-releases";

export const TraceSpan = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  driver: TraceDriver,
  conversationId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  runHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  spanId,
  parentSpanId: Schema.optionalKey(spanId),
  name: Schema.Literals([
    "t3.run",
    "agent.turn",
    "workspace.prepare",
    "chat",
    "executor.request",
    "agent.error",
    "agent.compaction",
    "agent.subagent",
    "tool.executor",
    "tool.mcp",
    "tool.command",
    "tool.file",
    "tool.search",
    "tool.other",
  ]),
  status: Schema.Literals(["completed", "interrupted", "failed", "cancelled"]),
  start: measure,
  end: measure,
  model: Schema.optionalKey(TraceModel),
  tool: Schema.optionalKey(TraceTool),
  exitCode: Schema.optionalKey(Schema.Int),
  httpStatus: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  ),
  failure: Schema.optionalKey(
    Schema.Literals([
      "usage_limit",
      "provider_error",
      "transport_error",
      "permission_error",
      "validation_error",
      "unknown",
    ]),
  ),
  cost: Schema.optionalKey(
    Schema.Struct({
      usd: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
      source: Schema.Literals(["provider", "provider_allocated"]),
    }),
  ),
  responseCount: Schema.optionalKey(measure),
  timing: Schema.optionalKey(Schema.Literals(["stream", "completion"])),
  userText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  assistantText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  usageStatus: Schema.optionalKey(Schema.Literals(["complete", "partial", "unavailable"])),
  mixedModels: Schema.optionalKey(Schema.Boolean),
  inputTokens: Schema.optionalKey(measure),
  outputTokens: Schema.optionalKey(measure),
  cachedTokens: Schema.optionalKey(measure),
  cacheCreationTokens: Schema.optionalKey(measure),
  reasoningTokens: Schema.optionalKey(measure),
  otherInputTokens: Schema.optionalKey(measure),
  otherOutputTokens: Schema.optionalKey(measure),
});
export type TraceSpan = typeof TraceSpan.Type;
export const TraceFeedback = Schema.Struct({
  revision: TraceSpan.fields.revision,
  driver: TraceDriver,
  runId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  comment: Schema.NonEmptyString.check(Schema.isMaxLength(2000)),
});
export const TraceBatch = Schema.NonEmptyArray(TraceSpan).check(Schema.isMaxLength(traceBatchSize));
