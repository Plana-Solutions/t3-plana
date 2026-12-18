import * as CloudflareRetry from "@distilled.cloud/cloudflare/Retry";
import * as CloudflareWorkers from "@distilled.cloud/cloudflare/workers";
import type * as Plan from "alchemy/Plan";
import type { StateService } from "alchemy/State";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { relayPublicDomainForStage } from "../../relay/src/deploymentConfig.ts";
import {
  assertPreviewStage,
  assertValidStageName,
  isEphemeralPreviewStage,
  policyStageOrigin,
  policyWorkersDevOrigin,
  relayPreviewOrigin,
} from "./stagePolicy.ts";

export { assertPreviewStage, isEphemeralPreviewStage };

const STACK_TARGET_NAMES = [
  "policy",
  "sandbox-wake",
  "bedrock",
  "ai-spend",
  "executor",
  "relay",
] as const;

export type StackTargetName = (typeof STACK_TARGET_NAMES)[number];

export interface StackTargetSpec {
  readonly name: StackTargetName;
  readonly stackName: string;
  readonly packageDir: string;
  readonly entrypoint: string;
  readonly defaultAllow: ReadonlyArray<string>;
  /** Worker logical IDs eligible for automatic rollback when this target's HTTP checks fail. */
  readonly autoRollbackWorkerIds: ReadonlyArray<string>;
}

// Entrypoints are repo-root relative so fork-owned tooling can drive upstream stacks
// (like infra/relay) without modifying upstream files.
const STACK_TARGETS: Readonly<Record<StackTargetName, StackTargetSpec>> = {
  policy: {
    name: "policy",
    stackName: "PlanaPolicy",
    packageDir: "infra/plana",
    entrypoint: "infra/plana/alchemy.run.ts",
    defaultAllow: [],
    autoRollbackWorkerIds: ["PlanaPolicyApi"],
  },
  "sandbox-wake": {
    name: "sandbox-wake",
    stackName: "PlanaSandboxWake",
    packageDir: "infra/plana",
    entrypoint: "infra/plana/sandboxWake.run.ts",
    // PlanaSandboxImage is replaced whenever sandbox t3.tgz changes (and retained in Daytona).
    defaultAllow: ["replace:PlanaSandboxImage"],
    autoRollbackWorkerIds: [],
  },
  bedrock: {
    name: "bedrock",
    stackName: "PlanaAiBedrock",
    packageDir: "infra/plana",
    entrypoint: "infra/plana/aiBedrock.run.ts",
    defaultAllow: [],
    autoRollbackWorkerIds: [],
  },
  "ai-spend": {
    name: "ai-spend",
    stackName: "PlanaAiSpend",
    packageDir: "infra/plana",
    entrypoint: "infra/plana/aiSpend.run.ts",
    defaultAllow: [],
    autoRollbackWorkerIds: [],
  },
  executor: {
    name: "executor",
    stackName: "PlanaExecutor",
    packageDir: "infra/executor",
    entrypoint: "infra/executor/alchemy.run.ts",
    defaultAllow: [],
    // Executor's only Worker is ExecutorBackupMonitor; OAuth/service smoke failures belong to Hetzner.
    autoRollbackWorkerIds: [],
  },
  relay: {
    name: "relay",
    stackName: "T3CodeRelay",
    packageDir: "infra/relay",
    entrypoint: "infra/relay/alchemy.run.ts",
    defaultAllow: [],
    // Relay's Worker is declared as Cloudflare.Worker<Api, {}>()("Api").
    autoRollbackWorkerIds: ["Api"],
  },
};

const TARGET_ALIASES: Readonly<Record<string, StackTargetName>> = {
  policy: "policy",
  "plana-policy": "policy",
  "alchemy.run.ts": "policy",
  "sandbox-wake": "sandbox-wake",
  sandboxwake: "sandbox-wake",
  "sandboxWake.run.ts": "sandbox-wake",
  bedrock: "bedrock",
  "ai-bedrock": "bedrock",
  "aiBedrock.run.ts": "bedrock",
  "ai-spend": "ai-spend",
  "aiSpend.run.ts": "ai-spend",
  executor: "executor",
  "plana-executor": "executor",
  relay: "relay",
  "t3code-relay": "relay",
};

export const PREVIEW_DEPLOY_ORDER: ReadonlyArray<StackTargetName> = [
  "sandbox-wake",
  "policy",
  "relay",
];

export const PREVIEW_DESTROY_ORDER: ReadonlyArray<StackTargetName> = [
  "relay",
  "policy",
  "sandbox-wake",
];

/**
 * Repo-relative paths that feed `infra/plana/scripts/pack-sandbox-t3.ts` (and therefore
 * `PlanaSandboxImage`). Shared with `deployDriver.test.ts` to keep `.depot/workflows/alchemy-plan.yml`
 * aligned with the packer's actual build inputs.
 */
export const SANDBOX_BUILD_INPUT_PATHS = [
  "apps/server",
  "packages",
  "patches",
  "scripts/lib",
  "vite.config.ts",
  "infra/plana/vite.config.ts",
  "infra/plana/scripts/pack-sandbox-t3.ts",
  "infra/plana/src/sandboxFiles.ts",
  "infra/plana/src/sandboxFiles.main.ts",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
] as const;

/**
 * Derives matched preview origins, stack references, isolated Relay client config path, and masks
 * inherited dev `/relay` credentials so preview stages never receive dev secrets or mutate `.env`.
 */
export const previewEnvironment = (stage: string, repoRoot?: string) => {
  assertPreviewStage(stage);
  const policy = policyWorkersDevOrigin(stage);
  const domain = relayPublicDomainForStage(stage, "planasolutions.ai");
  const relay = `https://${domain}`;
  const previewEnvFile = repoRoot
    ? `${repoRoot.replace(/\/+$/u, "")}/.env.preview-${stage}`
    : `.env.preview-${stage}`;
  return {
    RELAY_DOMAIN: domain,
    RELAY_POLICY_STACK: STACK_TARGETS.policy.stackName,
    RELAY_SANDBOX_WAKE_STACK: STACK_TARGETS["sandbox-wake"].stackName,
    PLANA_AUTH_BASE_URL: policy,
    PLANA_AUTH_ISSUER: policy,
    PLANA_AUTH_JWKS_URL: `${policy}/api/plana-auth/jwks`,
    PLANA_AUTH_AUDIENCE: relay,
    PLANA_RELAY_URL: relay,
    T3CODE_RELAY_URL: relay,
    T3CODE_PREVIEW_RELAY_URL: relay,
    T3CODE_RELAY_CLIENT_CONFIG_ENV: previewEnvFile,
    PLANA_POLICY_URL: policy,
    PLANA_BACKUP_CREDENTIALS_URL: `${policy}/v1/sandbox-backup-credentials`,
    // Mask inherited dev `/relay` credentials so preview Relay cannot accept dev webhooks,
    // send push notifications, verify dev Clerk/T3 Chat tokens, or emit dev telemetry/alerts.
    PLANA_ACCOUNT_WEBHOOK_SECRET: "",
    APNS_ENABLED: "false",
    FCM_SERVICE_ACCOUNT: "",
    CLERK_SECRET_KEY: "",
    CLERK_PUBLISHABLE_KEY: "",
    T3CHAT_LINK_SECRET: "",
    PLANA_POSTHOG_PROJECT_TOKEN: "",
    PLANA_POSTHOG_SURVEY_ID: "",
    AXIOM_RELAY_WORKER_INGEST_TOKEN: "",
    RELAY_ALERT_NOTIFIER_ID: "",
    RELAY_WARNING_NOTIFIER_ID: "",
  };
};

export const resolveStackTarget = (
  input: string,
  repoRoot?: string,
): StackTargetSpec | undefined => {
  const trimmed = input.trim();
  const alias = TARGET_ALIASES[trimmed] ?? TARGET_ALIASES[trimmed.toLowerCase()];
  if (alias !== undefined) return STACK_TARGETS[alias];
  let normalized = trimmed.replaceAll("\\", "/");
  if (repoRoot) {
    const normalizedRoot = `${repoRoot.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
    if (normalized.startsWith(normalizedRoot)) {
      normalized = normalized.slice(normalizedRoot.length);
    }
  }
  normalized = normalized.replace(/^\.\//, "");
  return Object.values(STACK_TARGETS).find(
    (spec) => spec.entrypoint === normalized || spec.entrypoint.endsWith(`/${normalized}`),
  );
};

export type DriverMode = "deploy" | "rollback" | "preview" | "preview-destroy" | "drift" | "watch";

export interface ParsedDriverArgs {
  readonly mode: DriverMode;
  readonly target: StackTargetSpec | undefined;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly breakLease: boolean;
  readonly detectDrift: boolean;
  readonly skipGitCheck: boolean;
  readonly skipSmoke: boolean;
  readonly skipBuild: boolean;
  readonly autoRollback: boolean;
  readonly watchSeconds: number;
  readonly intervalSeconds: number;
  readonly urlOverride: string | undefined;
  readonly receiptPath: string | undefined;
  readonly allow: ReadonlyArray<string>;
  readonly forbidWriteTypes: ReadonlyArray<string>;
}

const MODE_NAMES = new Set<string>(["rollback", "preview", "preview-destroy", "drift", "watch"]);

const parseOptionValue = (
  argv: ReadonlyArray<string>,
  index: number,
  flag: string,
  inlineValue: string | undefined,
): { readonly value: string; readonly nextIndex: number } => {
  const value = inlineValue ?? argv[index + 1];
  if (value === undefined || value.trim().length === 0 || value.startsWith("-")) {
    throw new Error(`Flag '${flag}' requires a non-option value.`);
  }
  return {
    value: value.trim(),
    nextIndex: inlineValue !== undefined ? index : index + 1,
  };
};

const parsePositiveInt = (raw: string, flag: string): number => {
  if (!/^[1-9][0-9]*$/u.test(raw)) {
    throw new Error(`${flag} must be a positive integer (got '${raw}').`);
  }
  return Number(raw);
};

const parseHttpsUrl = (raw: string, flag: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${flag} must be a valid https:// URL (got '${raw}').`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${flag} must use https:// (got '${raw}').`);
  }
  return stripTrailingSlash(parsed.href);
};

const ALLOWED_FLAGS_BY_MODE: Readonly<Record<DriverMode, ReadonlySet<string>>> = {
  deploy: new Set([
    "--stage",
    "--dry-run",
    "--force",
    "--break-lease",
    "--detect-drift",
    "--skip-git-check",
    "--skip-smoke",
    "--skip-build",
    "--no-auto-rollback",
    "--watch",
    "--interval",
    "--url",
    "--allow",
    "--forbid-write",
  ]),
  drift: new Set(["--stage"]),
  watch: new Set(["--stage", "--duration", "--watch", "--interval", "--url"]),
  rollback: new Set([
    "--stage",
    "--dry-run",
    "--force",
    "--break-lease",
    "--skip-smoke",
    "--url",
    "--receipt",
  ]),
  preview: new Set([
    "--stage",
    "--dry-run",
    "--force",
    "--break-lease",
    "--detect-drift",
    "--skip-smoke",
    "--skip-build",
    "--no-auto-rollback",
    "--watch",
    "--interval",
    "--allow",
    "--forbid-write",
  ]),
  "preview-destroy": new Set(["--stage", "--dry-run", "--break-lease"]),
};

/** Strictly parses CLI arguments for `safe-deploy.ts`, rejecting malformed flags, unsafe stages, and unknown entrypoints. */
export const parseDriverArgs = (
  argv: ReadonlyArray<string>,
  repoRoot?: string,
): ParsedDriverArgs => {
  const first = argv[0];
  let mode: DriverMode = "deploy";
  let startIndex = 0;
  if (first !== undefined && MODE_NAMES.has(first)) {
    mode = first as DriverMode;
    startIndex = 1;
  }

  const allowedFlags = ALLOWED_FLAGS_BY_MODE[mode];
  const positional: Array<string> = [];
  let stage: string | undefined;
  let dryRun = false;
  let force = false;
  let breakLease = false;
  let detectDrift = false;
  let skipGitCheck = false;
  let skipSmoke = false;
  let skipBuild = false;
  let autoRollback = true;
  let watchSeconds = 0;
  let intervalSeconds = 5;
  let urlOverride: string | undefined;
  let receiptPath: string | undefined;
  const allow: Array<string> = [];
  const forbidWriteTypes: Array<string> = [];

  for (let index = startIndex; index < argv.length; index++) {
    const token = argv[index]!;
    if (!token.startsWith("-")) {
      positional.push(token);
      continue;
    }
    const eqIndex = token.indexOf("=");
    const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);

    if (!allowedFlags.has(flag)) {
      throw new Error(`Flag '${flag}' is not supported in '${mode}' mode.`);
    }

    switch (flag) {
      case "--dry-run":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        dryRun = true;
        break;
      case "--force":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        force = true;
        break;
      case "--break-lease":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        breakLease = true;
        break;
      case "--detect-drift":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        detectDrift = true;
        break;
      case "--skip-git-check":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        skipGitCheck = true;
        break;
      case "--skip-smoke":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        skipSmoke = true;
        break;
      case "--skip-build":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        skipBuild = true;
        break;
      case "--no-auto-rollback":
        if (inlineValue !== undefined) throw new Error(`Flag '${flag}' does not take a value.`);
        autoRollback = false;
        break;
      case "--stage": {
        const parsed = parseOptionValue(argv, index, flag, inlineValue);
        stage = parsed.value;
        index = parsed.nextIndex;
        break;
      }
      case "--watch":
      case "--duration": {
        const parsed = parseOptionValue(argv, index, flag, inlineValue);
        watchSeconds = parsePositiveInt(parsed.value, flag);
        index = parsed.nextIndex;
        break;
      }
      case "--interval": {
        const parsed = parseOptionValue(argv, index, flag, inlineValue);
        intervalSeconds = parsePositiveInt(parsed.value, flag);
        index = parsed.nextIndex;
        break;
      }
      case "--url": {
        const parsed = parseOptionValue(argv, index, flag, inlineValue);
        urlOverride = parseHttpsUrl(parsed.value, flag);
        index = parsed.nextIndex;
        break;
      }
      case "--receipt": {
        const parsed = parseOptionValue(argv, index, flag, inlineValue);
        receiptPath = parsed.value;
        index = parsed.nextIndex;
        break;
      }
      case "--allow": {
        const parsed = parseOptionValue(argv, index, flag, inlineValue);
        allow.push(
          ...parsed.value
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean),
        );
        index = parsed.nextIndex;
        break;
      }
      case "--forbid-write": {
        const parsed = parseOptionValue(argv, index, flag, inlineValue);
        forbidWriteTypes.push(
          ...parsed.value
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean),
        );
        index = parsed.nextIndex;
        break;
      }
      default:
        throw new Error(`Unknown flag '${flag}'.`);
    }
  }

  if (!stage) {
    throw new Error("Missing required --stage <stage>.");
  }
  assertValidStageName(stage);

  if (mode === "preview" || mode === "preview-destroy") {
    if (positional.length > 0) {
      throw new Error(`Unexpected positional argument(s) for '${mode}': ${positional.join(", ")}`);
    }
    assertPreviewStage(stage);
    return {
      mode,
      target: undefined,
      stage,
      dryRun,
      force,
      breakLease,
      detectDrift,
      skipGitCheck,
      skipSmoke,
      skipBuild,
      autoRollback,
      watchSeconds,
      intervalSeconds,
      urlOverride,
      receiptPath,
      allow,
      forbidWriteTypes,
    };
  }

  if (positional.length > 1) {
    throw new Error(`Unexpected extra positional argument(s): ${positional.slice(1).join(", ")}`);
  }

  const assertPreviewTargetSupported = (target: StackTargetSpec) => {
    if (
      isEphemeralPreviewStage(stage) &&
      !(PREVIEW_DEPLOY_ORDER as ReadonlyArray<string>).includes(target.name)
    ) {
      throw new Error(
        `Target '${target.name}' is not supported on ephemeral preview stage '${stage}'. Supported preview targets: ${PREVIEW_DEPLOY_ORDER.join(", ")}.`,
      );
    }
  };

  const rawTarget = positional[0];
  if (mode === "rollback" || mode === "drift" || mode === "watch") {
    if (!rawTarget) {
      throw new Error(
        `Missing required target for '${mode}' (e.g. '${mode} policy --stage ${stage}').`,
      );
    }
    const target = resolveStackTarget(rawTarget, repoRoot);
    if (!target) {
      throw new Error(`Unknown stack target '${rawTarget}' for '${mode}'.`);
    }
    assertPreviewTargetSupported(target);
    return {
      mode,
      target,
      stage,
      dryRun,
      force,
      breakLease,
      detectDrift,
      skipGitCheck,
      skipSmoke,
      skipBuild,
      autoRollback,
      watchSeconds: mode === "watch" ? (watchSeconds > 0 ? watchSeconds : 30) : watchSeconds,
      intervalSeconds,
      urlOverride,
      receiptPath,
      allow,
      forbidWriteTypes,
    };
  }

  const targetInput = rawTarget ?? "policy";
  const target = resolveStackTarget(targetInput, repoRoot);
  if (!target) {
    throw new Error(
      `Unknown stack target '${targetInput}'. Use a registered target (${STACK_TARGET_NAMES.join(", ")}) or its canonical entrypoint path.`,
    );
  }
  assertPreviewTargetSupported(target);
  return {
    mode,
    target,
    stage,
    dryRun,
    force,
    breakLease,
    detectDrift,
    skipGitCheck,
    skipSmoke,
    skipBuild,
    autoRollback,
    watchSeconds,
    intervalSeconds,
    urlOverride,
    receiptPath,
    allow,
    forbidWriteTypes,
  };
};

export interface ProdGitState {
  readonly branch: string;
  readonly headSha: string;
  readonly originMainSha: string;
  readonly dirty: boolean;
}

export const assertProdGitState = (state: ProdGitState): void => {
  const problems: Array<string> = [];
  if (state.dirty) {
    problems.push("working tree has uncommitted changes");
  }
  if (state.branch !== "main") {
    problems.push(`checked out branch is '${state.branch}', expected 'main'`);
  }
  if (state.headSha !== state.originMainSha) {
    problems.push(
      `HEAD (${state.headSha.slice(0, 10)}) does not match origin/main (${state.originMainSha.slice(0, 10)})`,
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `Refusing prod deploy: ${problems.join("; ")}. Push and check out origin/main (or pass --skip-git-check for an intentional emergency override).`,
    );
  }
};

export interface SmokeCheckSpec {
  readonly label: string;
  readonly url: string;
  readonly expect: "health-ok" | "jwks-keys" | "json-object";
}

const stripTrailingSlash = (url: string) => url.replace(/\/+$/, "");

const outputUrl = (outputs: unknown): string | undefined => {
  if (outputs === null || typeof outputs !== "object" || !("url" in outputs)) return undefined;
  const url = (outputs as { readonly url?: unknown }).url;
  return typeof url === "string" && url.startsWith("https://")
    ? stripTrailingSlash(url)
    : undefined;
};

export const buildSmokeChecks = (input: {
  readonly target: StackTargetName;
  readonly stage: string;
  readonly outputs: unknown;
  readonly urlOverride?: string | undefined;
}): ReadonlyArray<SmokeCheckSpec> => {
  const { target, stage, outputs, urlOverride } = input;
  const override =
    urlOverride && urlOverride.startsWith("https://") ? stripTrailingSlash(urlOverride) : undefined;
  const fromOutputs = outputUrl(outputs);

  if (target === "policy") {
    const policyUrl = override ?? fromOutputs ?? policyStageOrigin(stage);
    const jwksUrl =
      override === undefined && stage === "prod"
        ? "https://dashboard.planasolutions.ai/api/plana-auth/jwks"
        : `${policyUrl}/api/plana-auth/jwks`;
    return [
      { label: "Plana Policy /health", url: `${policyUrl}/health`, expect: "health-ok" },
      { label: "Plana Policy JWKS", url: jwksUrl, expect: "jwks-keys" },
    ];
  }

  if (target === "relay") {
    const relayUrl =
      override ??
      fromOutputs ??
      (stage === "prod"
        ? "https://relay.planasolutions.ai"
        : stage === "staging"
          ? "https://relay-staging.planasolutions.ai"
          : stage === "dev"
            ? "https://relay-dev.planasolutions.ai"
            : isEphemeralPreviewStage(stage)
              ? relayPreviewOrigin(stage)
              : undefined);
    if (!relayUrl) return [];
    return [{ label: "T3 Code Relay /health", url: `${relayUrl}/health`, expect: "health-ok" }];
  }

  if (target === "executor") {
    const slug = stage
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "");
    const executorUrl =
      override ??
      fromOutputs ??
      (stage === "prod"
        ? "https://executor-next.planasolutions.ai"
        : `https://executor-${slug}-dev.planasolutions.ai`);
    return [
      {
        label: "Plana Executor OAuth metadata",
        url: `${executorUrl}/oauth/client-metadata.json`,
        expect: "json-object",
      },
    ];
  }

  return [];
};

export const verifySmokeBody = (expect: SmokeCheckSpec["expect"], body: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    if (expect === "health-ok") {
      return (parsed as { readonly ok?: unknown }).ok === true;
    }
    if (expect === "json-object") {
      return true;
    }
    if (expect === "jwks-keys") {
      const keys = (parsed as { readonly keys?: unknown }).keys;
      return Array.isArray(keys) && keys.length > 0;
    }
  } catch {
    return false;
  }
  return false;
};

const VersionAllocationSchema = Schema.Struct({
  versionId: Schema.String,
  percentage: Schema.Number,
});

export type VersionAllocation = typeof VersionAllocationSchema.Type;

const WorkerSnapshotSchema = Schema.Struct({
  logicalId: Schema.String,
  scriptName: Schema.String,
  accountId: Schema.String,
  action: Schema.optionalKey(Schema.String),
  previousVersionId: Schema.NullOr(Schema.String),
  previousAllocation: Schema.optionalKey(Schema.Array(VersionAllocationSchema)),
  deployedVersionId: Schema.NullOr(Schema.String),
  deployedDeploymentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type WorkerSnapshot = typeof WorkerSnapshotSchema.Type;

const ApplyReceiptSchema = Schema.Struct({
  target: Schema.String,
  stackName: Schema.String,
  stage: Schema.String,
  commitSha: Schema.String,
  appliedAt: Schema.String,
  deploymentId: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(
    Schema.Literals(["applying", "applied", "rolling-back", "rolled-back"]),
  ),
  rolledBack: Schema.optionalKey(Schema.Boolean),
  ambiguousShift: Schema.optionalKey(Schema.Boolean),
  workers: Schema.Array(WorkerSnapshotSchema),
});

export type ApplyReceipt = typeof ApplyReceiptSchema.Type;

export const encodeApplyReceipt = Schema.encodeSync(Schema.fromJsonString(ApplyReceiptSchema));
export const decodeApplyReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(ApplyReceiptSchema),
);

const ReplacementAnchorSchema = Schema.Struct({
  accountId: Schema.NullOr(Schema.String),
  scriptName: Schema.NullOr(Schema.String),
  previousDeploymentId: Schema.NullOr(Schema.String),
  previousVersionId: Schema.NullOr(Schema.String),
  previousAllocation: Schema.Array(VersionAllocationSchema),
  previousSecretNames: Schema.Array(Schema.String),
  requireUnchanged: Schema.optionalKey(Schema.Boolean),
  requireChange: Schema.optionalKey(Schema.Boolean),
  allowPrecreate: Schema.optionalKey(Schema.Boolean),
  precreatePolicyVersion: Schema.optionalKey(Schema.Literal(2)),
});

export type ReplacementAnchor = typeof ReplacementAnchorSchema.Type;

const ReplacementIntentWorkerSchema = Schema.Struct({
  logicalId: Schema.String,
  fqn: Schema.String,
  previousScriptName: Schema.optionalKey(Schema.String),
  previousAccountId: Schema.optionalKey(Schema.String),
  previousVersionId: Schema.optionalKey(Schema.String),
  previousDeploymentId: Schema.optionalKey(Schema.String),
  anchor: Schema.optionalKey(ReplacementAnchorSchema),
});

const ReplacementIntentSchema = Schema.Struct({
  target: Schema.String,
  stackName: Schema.String,
  stage: Schema.String,
  recordedAt: Schema.String,
  workers: Schema.Array(ReplacementIntentWorkerSchema),
});

export type ReplacementIntent = typeof ReplacementIntentSchema.Type;

const encodeReplacementIntent = Schema.encodeSync(Schema.fromJsonString(ReplacementIntentSchema));
const decodeReplacementIntent = Schema.decodeUnknownSync(
  Schema.fromJsonString(ReplacementIntentSchema),
);

export const changedWorkers = (workers: ReadonlyArray<WorkerSnapshot>) =>
  workers.filter(
    (worker): worker is WorkerSnapshot & { previousVersionId: string; deployedVersionId: string } =>
      worker.previousVersionId !== null &&
      worker.deployedVersionId !== null &&
      worker.previousVersionId !== worker.deployedVersionId,
  );

const stripWorkerVersionAttrs = (attr: Record<string, unknown> | undefined) => {
  if (!attr) return attr;
  const next = { ...attr };
  delete next.hash;
  delete next.versionId;
  delete next.deploymentId;
  return next;
};

// Separate stack outputs survive ephemeral runners without replacing the service's public output.
// Pending receipts stay isolated from confirmed receipts so an interrupted deploy never destroys
// the last confirmed rollback target.
export const rollbackStore = (state: StateService, stack: { name: string; stage: string }) => {
  const confirmedKey = { stack: stack.name + "WorkerRollback", stage: stack.stage };
  const pendingKey = { stack: stack.name + "WorkerRollbackPending", stage: stack.stage };
  const fileRecoveryKey = { stack: stack.name + "WorkerRollbackFileRecovery", stage: stack.stage };
  const replacementKey = { stack: stack.name + "WorkerReplacementIntent", stage: stack.stage };
  const decodeOptional = (value: unknown) =>
    value === undefined || value === null ? undefined : decodeApplyReceipt(value);
  const decodeOptionalReplacement = (value: unknown) =>
    value === undefined || value === null ? undefined : decodeReplacementIntent(value);
  const workerRow = Effect.fn("Rollback.workerRow")(function* (fqn: string) {
    const resource = { stack: stack.name, stage: stack.stage, fqn };
    const row = yield* state.get(resource);
    if (
      !row ||
      row.kind === "action" ||
      row.resourceType !== "Cloudflare.Worker" ||
      (row.status !== "created" &&
        row.status !== "updated" &&
        row.status !== "updating" &&
        row.status !== "replaced")
    ) {
      return undefined;
    }
    return { resource, row };
  });
  const workerState = Effect.fn("Rollback.workerState")(function* (
    fqn: string,
    worker: Pick<WorkerSnapshot, "accountId" | "scriptName">,
  ) {
    const found = yield* workerRow(fqn);
    if (!found) return undefined;
    const { resource, row } = found;
    const identityAttr = row.attr ?? (row.status === "updating" ? row.old.attr : undefined);
    if (
      identityAttr?.accountId !== worker.accountId ||
      (identityAttr.workerName ?? identityAttr.scriptName) !== worker.scriptName
    ) {
      return undefined;
    }
    return { resource, row };
  });
  return {
    save: (receipt: ApplyReceipt) => {
      const workers =
        receipt.status === "rolled-back"
          ? receipt.workers.filter((worker) => worker.previousVersionId !== null)
          : changedWorkers(receipt.workers);
      return workers.length === 0
        ? Effect.void
        : state.setOutput({
            ...confirmedKey,
            value: encodeApplyReceipt({ ...receipt, workers }),
          });
    },
    clearConfirmed: () => state.setOutput({ ...confirmedKey, value: null }),
    savePending: (receipt: ApplyReceipt) => {
      const workers = receipt.workers.filter((worker) => worker.previousVersionId !== null);
      return workers.length === 0
        ? Effect.void
        : state.setOutput({
            ...pendingKey,
            value: encodeApplyReceipt({ ...receipt, status: "applying", workers }),
          });
    },
    saveRollingBack: (receipt: ApplyReceipt) => {
      const workers = receipt.workers.filter((worker) => worker.previousVersionId !== null);
      return workers.length === 0
        ? Effect.void
        : state.setOutput({
            ...pendingKey,
            value: encodeApplyReceipt({
              ...receipt,
              status: "rolling-back",
              ambiguousShift: true,
              workers,
            }),
          });
    },
    clearPending: () => state.setOutput({ ...pendingKey, value: null }),
    restorePending: (previous: ApplyReceipt | undefined) =>
      previous === undefined
        ? state.setOutput({ ...pendingKey, value: null })
        : state.setOutput({ ...pendingKey, value: encodeApplyReceipt(previous) }),
    saveFileRecovery: (receipt: ApplyReceipt) => {
      const workers = receipt.workers.filter((worker) => worker.previousVersionId !== null);
      return workers.length === 0
        ? Effect.void
        : state.setOutput({
            ...fileRecoveryKey,
            value: encodeApplyReceipt({
              ...receipt,
              status: "rolling-back",
              ambiguousShift: true,
              workers,
            }),
          });
    },
    clearFileRecovery: () => state.setOutput({ ...fileRecoveryKey, value: null }),
    restoreFileRecovery: (previous: ApplyReceipt | undefined) =>
      previous === undefined
        ? state.setOutput({ ...fileRecoveryKey, value: null })
        : state.setOutput({ ...fileRecoveryKey, value: encodeApplyReceipt(previous) }),
    saveReplacementIntent: (intent: ReplacementIntent) =>
      intent.workers.length === 0
        ? Effect.void
        : state.setOutput({
            ...replacementKey,
            value: encodeReplacementIntent(intent),
          }),
    clearReplacementIntent: () => state.setOutput({ ...replacementKey, value: null }),
    clearAll: Effect.fn("Rollback.clearAll")(function* () {
      yield* state.deleteStack(replacementKey);
      yield* state.deleteStack(fileRecoveryKey);
      yield* state.deleteStack(pendingKey);
      yield* state.deleteStack(confirmedKey);
    }),
    load: Effect.map(state.getOutput(confirmedKey), decodeOptional),
    loadPending: Effect.map(state.getOutput(pendingKey), decodeOptional),
    loadFileRecovery: Effect.map(state.getOutput(fileRecoveryKey), decodeOptional),
    loadReplacementIntent: Effect.map(state.getOutput(replacementKey), decodeOptionalReplacement),
    outputs: state.getOutput({ stack: stack.name, stage: stack.stage }),
    readWorkerIdentity: (fqn: string) =>
      Effect.map(workerRow(fqn), (entry) => ({
        accountId: readAttrString(entry?.row.attr, "accountId") ?? null,
        scriptName:
          readAttrString(entry?.row.attr, "workerName") ??
          readAttrString(entry?.row.attr, "scriptName") ??
          null,
        versionId: readAttrString(entry?.row.attr, "versionId") ?? null,
        deploymentId: readAttrString(entry?.row.attr, "deploymentId") ?? null,
      })),
    readReplacementCandidate: Effect.fn("Rollback.readReplacementCandidate")(function* (
      fqn: string,
    ) {
      const row = yield* state.get({ stack: stack.name, stage: stack.stage, fqn });
      if (
        !row ||
        row.kind === "action" ||
        row.resourceType !== "Cloudflare.Worker" ||
        (row.status !== "created" &&
          row.status !== "updated" &&
          row.status !== "updating" &&
          row.status !== "replaced" &&
          row.status !== "replacing")
      ) {
        return undefined;
      }
      return {
        status: row.status,
        instanceId:
          typeof row.instanceId === "string" && row.instanceId.length > 0 ? row.instanceId : null,
        accountId: readAttrString(row.attr, "accountId") ?? null,
        scriptName:
          readAttrString(row.attr, "workerName") ?? readAttrString(row.attr, "scriptName") ?? null,
        secretNames: readAttrStringArray(row.attr, "secretNames"),
      };
    }),
    readWorkerDeploymentState: (
      fqn: string,
      worker: Pick<WorkerSnapshot, "accountId" | "scriptName">,
    ) =>
      Effect.map(workerState(fqn, worker), (entry) => ({
        versionId: readAttrString(entry?.row.attr, "versionId") ?? null,
        deploymentId: readAttrString(entry?.row.attr, "deploymentId") ?? null,
        secretNames: readAttrStringArray(entry?.row.attr, "secretNames"),
      })),
    invalidate: Effect.fn("Rollback.invalidate")(function* (fqn: string, worker: WorkerSnapshot) {
      const entry = yield* workerState(fqn, worker);
      if (!entry) throw new Error(`Worker state mismatch for ${worker.scriptName}`);
      const { resource, row } = entry;
      // Invalidate before changing traffic. Even an interrupted rollback must force a fresh diff.
      if (row.status === "updating") {
        const nextRow = {
          ...row,
          ...(row.attr ? { attr: stripWorkerVersionAttrs(row.attr) } : {}),
          old: {
            ...row.old,
            attr: stripWorkerVersionAttrs(row.old.attr) ?? row.old.attr,
          },
        };
        yield* state.set({ ...resource, value: nextRow });
        return;
      }
      const attr = stripWorkerVersionAttrs(row.attr) ?? {};
      yield* state.set({ ...resource, value: { ...row, attr } });
    }),
  };
};

const BuildStampSchema = Schema.Struct({
  version: Schema.String,
  inputsDigest: Schema.String,
  tarballSha256: Schema.String,
  sandboxFilesSha256: Schema.String,
  builtAt: Schema.String,
});

export type BuildStamp = typeof BuildStampSchema.Type;

export const encodeBuildStamp = Schema.encodeSync(Schema.fromJsonString(BuildStampSchema));
export const decodeBuildStamp = Schema.decodeUnknownSync(Schema.fromJsonString(BuildStampSchema));

export const isBuildStampMatch = (
  stamp: BuildStamp,
  current: {
    readonly version: string;
    readonly inputsDigest: string;
    readonly tarballSha256: string | null;
    readonly sandboxFilesSha256: string | null;
  },
): boolean =>
  current.tarballSha256 !== null &&
  current.sandboxFilesSha256 !== null &&
  stamp.version === current.version &&
  stamp.inputsDigest === current.inputsDigest &&
  stamp.tarballSha256 === current.tarballSha256 &&
  stamp.sandboxFilesSha256 === current.sandboxFilesSha256;

export interface PlannedWorkerRef {
  readonly logicalId: string;
  readonly fqn: string;
  readonly scriptName: string;
  readonly accountId: string;
  readonly action: string;
  readonly persistedVersionId: string | null;
  readonly previousSecretNames: ReadonlyArray<string>;
}

const readAttrString = (attr: unknown, key: string): string | undefined => {
  if (attr === null || typeof attr !== "object" || !(key in attr)) return undefined;
  const value = (attr as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const readAttrStringArray = (attr: unknown, key: string): ReadonlyArray<string> => {
  if (attr === null || typeof attr !== "object" || !(key in attr)) return [];
  const value = (attr as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
};

/**
 * Extracts existing Cloudflare Workers being updated in-place by a native Alchemy plan for
 * version-rollback tracking. Physical replacements (`action === "replace"`) change Worker script
 * identity and are handled separately via `extractReplacedWorkers`.
 */
export const extractPlannedWorkers = (
  plan: Pick<Plan.Plan, "resources">,
  excludeFqns?: ReadonlySet<string>,
): ReadonlyArray<PlannedWorkerRef> => {
  const workers: Array<PlannedWorkerRef> = [];
  for (const node of Object.values(plan.resources)) {
    if (
      node.resource.Type !== "Cloudflare.Worker" ||
      node.action === "create" ||
      node.action === "noop" ||
      node.action === "replace" ||
      excludeFqns?.has(node.resource.FQN)
    ) {
      continue;
    }
    const state = "state" in node ? node.state : undefined;
    const attr = state && "attr" in state ? state.attr : undefined;
    const scriptName = readAttrString(attr, "workerName") ?? readAttrString(attr, "scriptName");
    const accountId = readAttrString(attr, "accountId");
    const persistedVersionId = readAttrString(attr, "versionId") ?? null;
    const previousSecretNames = readAttrStringArray(attr, "secretNames");
    if (!scriptName || !accountId) {
      throw new Error(`Cannot identify existing Worker ${node.resource.LogicalId} for rollback`);
    }
    workers.push({
      logicalId: node.resource.LogicalId,
      fqn: node.resource.FQN,
      scriptName,
      accountId,
      action: node.action,
      persistedVersionId,
      previousSecretNames,
    });
  }
  return workers.toSorted((left, right) => left.logicalId.localeCompare(right.logicalId));
};

export interface ReplacedWorkerRef {
  readonly logicalId: string;
  readonly fqn: string;
  readonly previousScriptName: string | undefined;
  readonly previousAccountId: string | undefined;
  readonly previousVersionId: string | undefined;
  readonly previousDeploymentId: string | undefined;
}

const readPreReplacementAttr = (state: unknown): unknown => {
  let current: unknown = state;
  const visited = new Set<object>();
  while (
    current !== null &&
    typeof current === "object" &&
    "status" in current &&
    ((current as { readonly status?: unknown }).status === "replaced" ||
      (current as { readonly status?: unknown }).status === "replacing") &&
    "old" in current &&
    (current as { readonly old?: unknown }).old !== undefined
  ) {
    if (visited.has(current)) {
      throw new Error("Cyclic Alchemy replacement state chain detected");
    }
    visited.add(current);
    current = (current as { readonly old?: unknown }).old;
  }
  return current !== null && typeof current === "object" && "attr" in current
    ? (current as { readonly attr?: unknown }).attr
    : undefined;
};

/** Builds a `ReplacedWorkerRef` from a Worker plan node by reading its pre-replacement attributes. */
export const extractReplacedWorkerFromNode = (node: Plan.Apply): ReplacedWorkerRef => {
  const state = "state" in node ? node.state : undefined;
  const attr = readPreReplacementAttr(state);
  return {
    logicalId: node.resource.LogicalId,
    fqn: node.resource.FQN,
    previousScriptName: readAttrString(attr, "workerName") ?? readAttrString(attr, "scriptName"),
    previousAccountId: readAttrString(attr, "accountId"),
    previousVersionId: readAttrString(attr, "versionId"),
    previousDeploymentId: readAttrString(attr, "deploymentId"),
  };
};

/**
 * Returns true when an Alchemy `replace` plan node for a Cloudflare Worker will ONLY run
 * post-replacement GC cleanup (deleting older generations without creating/updating the Worker).
 */
export const isCleanupOnlyWorkerReplace = (node: Plan.Apply): boolean =>
  node.resource.Type === "Cloudflare.Worker" &&
  node.action === "replace" &&
  node.restart !== true &&
  "state" in node &&
  node.state !== undefined &&
  typeof node.state === "object" &&
  "status" in node.state &&
  node.state.status === "replaced";

/** Extracts Cloudflare Workers undergoing an approved physical replacement (`action === "replace"`). */
export const extractReplacedWorkers = (
  plan: Pick<Plan.Plan, "resources">,
): ReadonlyArray<ReplacedWorkerRef> => {
  const workers: Array<ReplacedWorkerRef> = [];
  for (const node of Object.values(plan.resources)) {
    if (node.resource.Type !== "Cloudflare.Worker" || node.action !== "replace") {
      continue;
    }
    workers.push(extractReplacedWorkerFromNode(node));
  }
  return workers.toSorted((left, right) => left.logicalId.localeCompare(right.logicalId));
};

/** Removes physically replaced Workers from a receipt so obsolete script names cannot be rolled back. */
export const pruneReplacedWorkersFromReceipt = (
  receipt: ApplyReceipt,
  replacedLogicalIds: ReadonlySet<string>,
): ApplyReceipt | undefined => {
  const remaining = receipt.workers.filter((worker) => !replacedLogicalIds.has(worker.logicalId));
  return remaining.length === 0 ? undefined : { ...receipt, workers: remaining };
};

export interface ActiveWorkerDeployment {
  readonly primaryVersionId: string | null;
  readonly isSplit: boolean;
  readonly allocation: ReadonlyArray<VersionAllocation>;
}

/** Extracts the active version allocation from Cloudflare's deployment history. */
export const inspectWorkerDeployment = (
  deployments: ReadonlyArray<{
    readonly versions: ReadonlyArray<{ readonly versionId: string; readonly percentage: number }>;
  }>,
): ActiveWorkerDeployment => {
  const latest = deployments[0];
  if (!latest || latest.versions.length === 0) {
    return { primaryVersionId: null, isSplit: false, allocation: [] };
  }
  const allocation = [...latest.versions]
    .toSorted((left, right) => right.percentage - left.percentage)
    .map((entry) => ({ versionId: entry.versionId, percentage: entry.percentage }));
  const primary = allocation[0]!;
  return {
    primaryVersionId: primary.versionId,
    isSplit: allocation.length > 1 || primary.percentage < 100,
    allocation,
  };
};

/** Selects the primary active version ID (100% or highest-weight entry) from Cloudflare's deployment history. */
export const activeWorkerVersionId = (
  deployments: ReadonlyArray<{
    readonly versions: ReadonlyArray<{ readonly versionId: string; readonly percentage: number }>;
  }>,
): string | null => inspectWorkerDeployment(deployments).primaryVersionId;

/** Compares two Worker traffic allocations as normalized sorted (versionId, percentage) pairs. */
export const allocationsEqual = (
  left: ReadonlyArray<VersionAllocation>,
  right: ReadonlyArray<VersionAllocation>,
): boolean => {
  if (left.length !== right.length) return false;
  const sort = (items: ReadonlyArray<VersionAllocation>) =>
    [...items].toSorted(
      (a, b) => a.versionId.localeCompare(b.versionId) || a.percentage - b.percentage,
    );
  const a = sort(left);
  const b = sort(right);
  return a.every(
    (entry, index) =>
      entry.versionId === b[index]!.versionId && entry.percentage === b[index]!.percentage,
  );
};

export interface WorkerDeploymentEntry {
  readonly id: string;
  readonly source?: string | null | undefined;
  readonly annotations?:
    | { readonly workersTriggeredBy?: string | null | undefined }
    | null
    | undefined;
  readonly versions: ReadonlyArray<{ readonly versionId: string; readonly percentage: number }>;
}

export type WorkerProvenanceResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly versionId: string;
      readonly deploymentId: string;
    }
  | { readonly ok: false; readonly retryable: boolean; readonly reason: string };

/**
 * Verifies post-apply Worker deployment provenance using Cloudflare's immutable deployment log
 * since `previousDeploymentId`. Rejects concurrent out-of-band deployments (>1 non-secret script
 * deployment, missing previous anchor, non-API source, or deployment ID mismatch).
 */
export const verifyWorkerApplyProvenance = (input: {
  readonly previousDeploymentId: string | null;
  readonly previousVersionId: string | null;
  readonly previousAllocation: ReadonlyArray<VersionAllocation>;
  readonly persistedVersionId: string | null;
  readonly persistedDeploymentId: string | null;
  readonly expectedSecretRemovals?: number | undefined;
  readonly maxScriptDeployments?: number | undefined;
  readonly requireChange?: boolean | undefined;
  readonly deployments: ReadonlyArray<WorkerDeploymentEntry>;
}): WorkerProvenanceResult => {
  if (!input.persistedVersionId) {
    return {
      ok: false,
      retryable: false,
      reason: "Alchemy state recorded no versionId after apply.",
    };
  }
  let newDeployments: ReadonlyArray<WorkerDeploymentEntry>;
  if (input.previousDeploymentId !== null) {
    const prevIndex = input.deployments.findIndex(
      (entry) => entry.id === input.previousDeploymentId,
    );
    if (prevIndex === -1) {
      return {
        ok: false,
        retryable: false,
        reason: `Previous deployment '${input.previousDeploymentId}' is no longer in recent deployment history — concurrent out-of-band deployments occurred.`,
      };
    }
    newDeployments = input.deployments.slice(0, prevIndex);
  } else {
    newDeployments = input.deployments;
  }
  const live = inspectWorkerDeployment(input.deployments);
  if (!live.primaryVersionId) {
    return { ok: false, retryable: true, reason: "Empty live Cloudflare deployment history." };
  }

  if (input.previousDeploymentId !== null && input.previousVersionId !== null) {
    const prevAlloc =
      input.previousAllocation.length > 0
        ? input.previousAllocation
        : [{ versionId: input.previousVersionId, percentage: 100 }];

    if (input.persistedVersionId === input.previousVersionId) {
      if (input.requireChange === true) {
        return {
          ok: false,
          retryable: false,
          reason: `Expected a new verified deployment after '${input.previousDeploymentId}', but Alchemy still records unchanged version ${input.persistedVersionId}.`,
        };
      }
      if (
        input.persistedDeploymentId !== null &&
        input.persistedDeploymentId !== input.previousDeploymentId
      ) {
        return {
          ok: false,
          retryable: false,
          reason: `Alchemy persisted deployment '${input.persistedDeploymentId}' for ${input.persistedVersionId}, which does not match live deployment '${input.previousDeploymentId}'.`,
        };
      }
      if (newDeployments.length > 0) {
        return {
          ok: false,
          retryable: false,
          reason: `Alchemy kept ${input.persistedVersionId}, but ${newDeployments.length} new Cloudflare deployment(s) appeared during apply.`,
        };
      }
      if (!allocationsEqual(live.allocation, prevAlloc)) {
        return {
          ok: false,
          retryable: false,
          reason: `Alchemy kept ${input.persistedVersionId}, but live Cloudflare allocation diverged from the recorded previous allocation.`,
        };
      }
      return {
        ok: true,
        changed: false,
        versionId: input.persistedVersionId,
        deploymentId: input.previousDeploymentId,
      };
    }
  }

  if (input.persistedDeploymentId === null) {
    return {
      ok: false,
      retryable: false,
      reason: "Alchemy state recorded no deploymentId for the changed Worker after apply.",
    };
  }

  const latest = input.deployments[0];
  const expectedAllocation = [{ versionId: input.persistedVersionId, percentage: 100 }] as const;
  if (!latest || !allocationsEqual(live.allocation, expectedAllocation)) {
    const observedDesc =
      live.allocation.map((entry) => `${entry.versionId}@${entry.percentage}%`).join(", ") ||
      "none";
    return {
      ok: false,
      retryable: true,
      reason: `Alchemy deployed ${input.persistedVersionId}@100%, but Cloudflare reports ${observedDesc}.`,
    };
  }
  if (latest.id !== input.persistedDeploymentId) {
    return {
      ok: false,
      retryable: false,
      reason: `Latest Cloudflare deployment '${latest.id}' does not match Alchemy's recorded deployment '${input.persistedDeploymentId}'.`,
    };
  }
  for (const entry of newDeployments) {
    if (entry.source !== "api") {
      return {
        ok: false,
        retryable: false,
        reason: `Out-of-band or unverified deployment '${entry.id}' with source '${entry.source || "missing"}' appeared during apply.`,
      };
    }
  }
  if (newDeployments.length === 0) {
    return {
      ok: false,
      retryable: false,
      reason:
        input.previousDeploymentId !== null
          ? `Expected a new script deployment after '${input.previousDeploymentId}', found none.`
          : "Expected a new script deployment on the fresh Worker, found none.",
    };
  }
  // Alchemy's Cloudflare WorkerProvider uploads the script first (optionally preceded by a
  // single `precreate` placeholder upload on fresh creation), then deletes obsolete secrets
  // (`deleteScriptSecret`). Walking oldest-to-newest, all script uploads must precede any
  // bounded secret-triggered deployments.
  const maxScriptDeployments = Math.max(1, input.maxScriptDeployments ?? 1);
  const maxAllowedSecretDeployments = Math.max(0, input.expectedSecretRemovals ?? 0);
  const chronological = [...newDeployments].reverse();
  let scriptDeployments = 0;
  let secretDeployments = 0;
  for (const entry of chronological) {
    const isSecret = entry.annotations?.workersTriggeredBy === "secret";
    if (isSecret) {
      if (scriptDeployments === 0) {
        return {
          ok: false,
          retryable: false,
          reason: `Secret-triggered deployment '${entry.id}' preceded the script upload — concurrent out-of-band secret change detected.`,
        };
      }
      secretDeployments++;
      continue;
    }
    if (secretDeployments > 0) {
      return {
        ok: false,
        retryable: false,
        reason: `Script deployment '${entry.id}' appeared after secret-triggered deployment(s) — concurrent out-of-band deployment detected.`,
      };
    }
    scriptDeployments++;
    if (scriptDeployments > maxScriptDeployments) {
      return {
        ok: false,
        retryable: false,
        reason:
          input.previousDeploymentId !== null
            ? `Expected at most ${maxScriptDeployments} new script deployment(s) after '${input.previousDeploymentId}', found extra script deployment '${entry.id}' — concurrent out-of-band deployment detected.`
            : `Expected at most ${maxScriptDeployments} script deployment(s) on fresh Worker, found extra script deployment '${entry.id}' — concurrent out-of-band deployment detected.`,
      };
    }
  }
  if (secretDeployments > maxAllowedSecretDeployments) {
    return {
      ok: false,
      retryable: false,
      reason: `Expected at most ${maxAllowedSecretDeployments} secret-triggered deployment(s), found ${secretDeployments} — concurrent out-of-band secret change detected.`,
    };
  }
  return {
    ok: true,
    changed: true,
    versionId: input.persistedVersionId,
    deploymentId: latest.id,
  };
};

export type PendingDeployCheck =
  | { readonly action: "proceed" }
  | { readonly action: "finalize-rollback"; readonly receipt: ApplyReceipt }
  | { readonly action: "block"; readonly reason: string };

/** Returns true only when `pending` and `confirmed` share a concrete (non-legacy) `deploymentId`. */
export const isPendingAlreadyPromoted = (
  pending: ApplyReceipt | undefined,
  confirmed: ApplyReceipt | undefined,
): boolean =>
  pending !== undefined &&
  confirmed !== undefined &&
  pending.deploymentId !== undefined &&
  confirmed.deploymentId === pending.deploymentId;

/**
 * Reconciles any existing pending receipt under the mutation lease BEFORE a new deploy writes a
 * fresh `applying` receipt, preventing a subsequent deploy from erasing an interrupted rollback
 * marker or silently overwriting an unresolved interrupted apply.
 */
export const classifyPendingBeforeDeploy = (input: {
  readonly pending: ApplyReceipt | undefined;
  readonly confirmed: ApplyReceipt | undefined;
  readonly pendingMatchesBaseline: boolean;
  readonly force: boolean;
}): PendingDeployCheck => {
  const { pending, confirmed, pendingMatchesBaseline, force } = input;
  if (!pending) return { action: "proceed" };
  if (pending.status === "rolling-back") {
    if (pendingMatchesBaseline) {
      return { action: "finalize-rollback", receipt: pending };
    }
    return {
      action: "block",
      reason:
        "An interrupted rollback is still in progress and live traffic has not returned to its rollback target. Finish recovery with `deploy:rollback` before starting a new deploy.",
    };
  }
  if (isPendingAlreadyPromoted(pending, confirmed)) {
    return { action: "proceed" };
  }
  if (!pendingMatchesBaseline && !force) {
    return {
      action: "block",
      reason:
        "An earlier interrupted deploy left live traffic diverged from its recorded baseline. Run `deploy:rollback` to restore it, or pass `--force` only if you intentionally want to deploy forward over it.",
    };
  }
  return { action: "proceed" };
};

/**
 * Selects the authoritative shared-state receipt for manual rollback.
 * Reconciles interrupted `rolling-back` markers first (preventing double-rollback across two
 * releases) and recognizes already-promoted pending receipts sharing `deploymentId` with confirmed.
 */
export const selectRollbackReceipt = (input: {
  readonly pending: ApplyReceipt | undefined;
  readonly confirmed: ApplyReceipt | undefined;
  readonly pendingChangedLive: boolean;
  readonly pendingRollbackComplete?: boolean | undefined;
}):
  | {
      readonly source: "confirmed" | "pending" | "rolling-back" | "rolling-back-complete";
      readonly receipt: ApplyReceipt;
    }
  | undefined => {
  const { pending, confirmed, pendingChangedLive, pendingRollbackComplete } = input;
  if (pending?.status === "rolling-back") {
    return pendingRollbackComplete
      ? { source: "rolling-back-complete", receipt: pending }
      : { source: "rolling-back", receipt: pending };
  }
  if (isPendingAlreadyPromoted(pending, confirmed) && confirmed) {
    return { source: "confirmed", receipt: confirmed };
  }
  if (pending && pendingChangedLive) {
    return { source: "pending", receipt: pending };
  }
  if (confirmed) {
    return { source: "confirmed", receipt: confirmed };
  }
  if (pending) {
    return { source: "pending", receipt: pending };
  }
  return undefined;
};

const DEFINITIVE_CLOUDFLARE_REJECTION_TAGS = new Set([
  "BadRequest",
  "Conflict",
  "DurableObjectExportNotInCode",
  "Forbidden",
  "InvalidRoute",
  "NotFound",
  "Unauthorized",
  "UnprocessableEntity",
  "WorkerNotFound",
]);

/**
 * Distinguishes definitive Cloudflare 4xx/domain rejections (where Cloudflare positively refused
 * to create the deployment) from ambiguous network, timeout, throttling, or 5xx errors (where a
 * deployment may have committed server-side). When `httpStatus` is supplied, any missing or
 * non-4xx/408/429 HTTP status is treated as ambiguous regardless of SDK error-code mapping.
 */
export const isDefinitiveCloudflareRejection = (
  error: unknown,
  httpStatus?: number | null,
): boolean => {
  if (httpStatus !== undefined) {
    if (
      httpStatus === null ||
      httpStatus < 400 ||
      httpStatus >= 500 ||
      httpStatus === 408 ||
      httpStatus === 429
    ) {
      return false;
    }
  }
  if (error === null || typeof error !== "object") return false;
  const record = error as { readonly _tag?: unknown; readonly status?: unknown };
  if (typeof record._tag === "string" && DEFINITIVE_CLOUDFLARE_REJECTION_TAGS.has(record._tag)) {
    return true;
  }
  if (
    typeof record.status === "number" &&
    record.status >= 400 &&
    record.status < 500 &&
    record.status !== 408 &&
    record.status !== 429
  ) {
    return true;
  }
  return false;
};

/**
 * Sends a single unretried Cloudflare Worker deployment POST while preserving the raw HTTP status
 * so transient 5xx/408/network responses can never trigger unguarded retries or be misclassified
 * as definitive rejections when the SDK maps an envelope error code (e.g. 10000) without status.
 */
export const sendRollbackDeploymentOnce = Effect.fn("Rollback.sendDeploymentOnce")(
  function* (input: {
    readonly context: unknown;
    readonly accountId: string;
    readonly scriptName: string;
    readonly force: boolean;
    readonly versions: ReadonlyArray<VersionAllocation>;
    readonly reason: string;
  }) {
    let rawHttpStatus: number | null = null;
    const baseClient = Context.getOption(
      input.context as Context.Context<never>,
      HttpClient.HttpClient,
    );
    const observedContext = Option.isSome(baseClient)
      ? Context.add(
          input.context as Context.Context<never>,
          HttpClient.HttpClient,
          HttpClient.tap(baseClient.value, (response) =>
            Effect.sync(() => {
              rawHttpStatus = response.status;
            }),
          ),
        )
      : input.context;

    return yield* CloudflareWorkers.createScriptDeployment({
      accountId: input.accountId,
      scriptName: input.scriptName,
      strategy: "percentage",
      ...(input.force ? { force: true } : {}),
      versions: [...input.versions],
      annotations: { workersMessage: input.reason },
    }).pipe(
      CloudflareRetry.none,
      Effect.provideContext(observedContext as never),
      Effect.as({ ok: true as const }),
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          error,
          httpStatus: rawHttpStatus,
          definitiveRejection: isDefinitiveCloudflareRejection(error, rawHttpStatus),
        }),
      ),
    );
  },
);

export interface PlannedWorkerRollback {
  readonly logicalId: string;
  readonly scriptName: string;
  readonly accountId: string;
  readonly liveVersionId: string;
  readonly expectedLiveDeploymentId: string | undefined;
  readonly expectedLiveAllocation: ReadonlyArray<VersionAllocation>;
  readonly targetVersions: ReadonlyArray<VersionAllocation>;
  readonly snapshot: WorkerSnapshot;
}

export type RollbackPlanResult =
  | { readonly ok: true; readonly workers: ReadonlyArray<PlannedWorkerRollback> }
  | { readonly ok: false; readonly reason: string };

/**
 * Validates a receipt against live Cloudflare Worker deployment allocations before rollback.
 * Rejects concurrent deployments, unverified receipts, unexpected live split traffic, and
 * already-rolled-back receipts unless explicitly overridden with `--force`.
 */
export const planWorkerRollbacks = (input: {
  readonly receipt: ApplyReceipt;
  readonly expectedTarget: StackTargetName;
  readonly expectedStackName: string;
  readonly expectedStage: string;
  readonly liveDeploymentsByLogicalId: ReadonlyMap<string, ActiveWorkerDeployment | null>;
  readonly liveDeploymentIdsByLogicalId?: ReadonlyMap<string, string | null> | undefined;
  readonly automatic: boolean;
  readonly force: boolean;
  readonly allowedLogicalIds?: ReadonlyArray<string> | undefined;
}): RollbackPlanResult => {
  const {
    receipt,
    expectedTarget,
    expectedStackName,
    expectedStage,
    liveDeploymentsByLogicalId,
    liveDeploymentIdsByLogicalId,
    automatic,
    force,
    allowedLogicalIds,
  } = input;

  if (
    receipt.target !== expectedTarget ||
    receipt.stackName !== expectedStackName ||
    receipt.stage !== expectedStage
  ) {
    return {
      ok: false,
      reason: `Receipt mismatch: file is for ${receipt.target}/${receipt.stackName}/${receipt.stage}, expected ${expectedTarget}/${expectedStackName}/${expectedStage}.`,
    };
  }

  if ((receipt.rolledBack === true || receipt.status === "rolled-back") && !force) {
    return {
      ok: false,
      reason: `Receipt for ${expectedTarget}/${expectedStage} was already rolled back. Pass --force only if you intentionally want to re-apply its rollback targets.`,
    };
  }

  if (receipt.status === "rolling-back" && !force) {
    return {
      ok: false,
      reason: `Previous rollback for ${expectedTarget}/${expectedStage} ended with an ambiguous request state (a delayed Cloudflare deployment POST may still be in flight). Confirm live Cloudflare deployment history has settled, then re-run \`deploy:rollback ${expectedTarget} --stage ${expectedStage} --force\` only if you intentionally want to submit a new rollback request.`,
    };
  }

  const allowedSet = allowedLogicalIds ? new Set(allowedLogicalIds) : undefined;
  const planned: Array<PlannedWorkerRollback> = [];

  for (const worker of receipt.workers) {
    if (allowedSet && !allowedSet.has(worker.logicalId)) continue;
    if (worker.action === "noop") continue;
    if (worker.previousVersionId === null) continue;

    const liveDeployment = liveDeploymentsByLogicalId.get(worker.logicalId) ?? null;
    if (!liveDeployment || !liveDeployment.primaryVersionId) {
      return {
        ok: false,
        reason: `Could not confirm live deployment allocation for Worker '${worker.scriptName}' before rollback.`,
      };
    }

    const previousAllocation =
      worker.previousAllocation && worker.previousAllocation.length > 0
        ? worker.previousAllocation
        : [{ versionId: worker.previousVersionId, percentage: 100 }];

    // A previous interrupted attempt may have restored part of a multi-Worker release.
    if (allocationsEqual(liveDeployment.allocation, previousAllocation) && !force) {
      continue;
    }

    if (worker.deployedVersionId === null && !force) {
      return {
        ok: false,
        reason: `Refusing rollback for '${worker.scriptName}': receipt has no confirmed deployed version (interrupted or unverified apply). Inspect live traffic and pass --force only if you intentionally want to roll back ${liveDeployment.primaryVersionId} -> ${worker.previousVersionId}.`,
      };
    }

    if (worker.deployedVersionId !== null && !force) {
      const expectedLive: ReadonlyArray<VersionAllocation> = [
        { versionId: worker.deployedVersionId, percentage: 100 },
      ];
      if (!allocationsEqual(liveDeployment.allocation, expectedLive)) {
        const liveDesc = liveDeployment.allocation
          .map((v) => `${v.versionId}@${v.percentage}%`)
          .join(", ");
        return {
          ok: false,
          reason: `Refusing rollback for '${worker.scriptName}': live allocation (${liveDesc}) does not match expected ${worker.deployedVersionId}@100% (a newer deployment or canary split is active).`,
        };
      }
      if (!worker.deployedDeploymentId) {
        return {
          ok: false,
          reason: `Refusing rollback for '${worker.scriptName}': receipt has no recorded deployed deployment ID (legacy or unverified receipt). Inspect live traffic and pass --force only if you intentionally want to roll back.`,
        };
      }
      const liveDeploymentId = liveDeploymentIdsByLogicalId?.get(worker.logicalId) ?? null;
      if (liveDeploymentId !== worker.deployedDeploymentId) {
        return {
          ok: false,
          reason: `Refusing rollback for '${worker.scriptName}': live deployment '${liveDeploymentId ?? "unknown"}' does not match receipt deployment '${worker.deployedDeploymentId}' (a newer deployment serving the same version is active).`,
        };
      }
    }

    if (automatic && (previousAllocation.length > 1 || previousAllocation[0]!.percentage < 100)) {
      return {
        ok: false,
        reason: `Refusing automatic rollback for '${worker.scriptName}': pre-deploy deployment was a split traffic allocation (${previousAllocation.map((v) => `${v.versionId}@${v.percentage}%`).join(", ")}).`,
      };
    }

    planned.push({
      logicalId: worker.logicalId,
      scriptName: worker.scriptName,
      accountId: worker.accountId,
      liveVersionId: liveDeployment.primaryVersionId,
      expectedLiveDeploymentId: liveDeploymentIdsByLogicalId?.get(worker.logicalId) ?? undefined,
      expectedLiveAllocation: liveDeployment.allocation,
      targetVersions: previousAllocation,
      snapshot: worker,
    });
  }

  if (planned.length === 0) {
    return {
      ok: false,
      reason: `Receipt for ${expectedTarget}/${expectedStage} has no pending changed Workers to roll back (all Workers may already be at the rollback target).`,
    };
  }

  return { ok: true, workers: planned };
};

export type WatchObservation =
  | { readonly route: string; readonly kind: "ok"; readonly status: number }
  | {
      readonly route: string;
      readonly kind: "http-error";
      readonly status: number;
      readonly detail: string;
    }
  | { readonly route: string; readonly kind: "transport-blip"; readonly detail: string };

export interface WatchVerdict {
  readonly ok: boolean;
  readonly reason:
    | "healthy"
    | "http-error"
    | "persistent-transport-failure"
    | "cycle-unreachable"
    | "transport-blip-ratio"
    | "no-healthy-observation";
  readonly detail: string;
  readonly totalObservations: number;
  readonly transportBlips: number;
}

const MAX_TRANSPORT_BLIP_RATIO = 0.05;

/**
 * Evaluates post-deploy watch cycles: HTTP errors fail immediately; transport blips allow up to
 * `max(1, floor(5% * total))` isolated hiccups while requiring ≥1 healthy observation per route.
 */
export const evaluateWatchCycles = (
  cycles: ReadonlyArray<ReadonlyArray<WatchObservation>>,
): WatchVerdict => {
  let totalObservations = 0;
  let transportBlips = 0;
  let unreachableStreak = 0;
  const routeBlipStreak = new Map<string, number>();
  const okByRoute = new Map<string, number>();

  for (const cycle of cycles) {
    if (cycle.length === 0) continue;
    let cycleUnreachable = true;
    for (const obs of cycle) {
      totalObservations++;
      if (!okByRoute.has(obs.route)) okByRoute.set(obs.route, 0);
      if (obs.kind === "http-error") {
        return {
          ok: false,
          reason: "http-error",
          detail: `${obs.route} returned HTTP ${obs.status}: ${obs.detail}`,
          totalObservations,
          transportBlips,
        };
      }
      if (obs.kind === "transport-blip") {
        transportBlips++;
        const nextStreak = (routeBlipStreak.get(obs.route) ?? 0) + 1;
        routeBlipStreak.set(obs.route, nextStreak);
        if (nextStreak >= 2) {
          return {
            ok: false,
            reason: "persistent-transport-failure",
            detail: `${obs.route} failed transport on ${nextStreak} consecutive cycles (${obs.detail})`,
            totalObservations,
            transportBlips,
          };
        }
      } else {
        cycleUnreachable = false;
        routeBlipStreak.set(obs.route, 0);
        okByRoute.set(obs.route, (okByRoute.get(obs.route) ?? 0) + 1);
      }
    }
    if (cycleUnreachable) {
      unreachableStreak++;
      if (unreachableStreak >= 2) {
        return {
          ok: false,
          reason: "cycle-unreachable",
          detail: `${unreachableStreak} consecutive watch cycles were completely unreachable`,
          totalObservations,
          transportBlips,
        };
      }
    } else {
      unreachableStreak = 0;
    }
  }

  for (const [route, okCount] of okByRoute) {
    if (okCount === 0) {
      return {
        ok: false,
        reason: "no-healthy-observation",
        detail: `${route} never produced a healthy 2xx response during watch`,
        totalObservations,
        transportBlips,
      };
    }
  }

  const maxAllowedBlips =
    totalObservations === 0
      ? 0
      : Math.max(1, Math.floor(totalObservations * MAX_TRANSPORT_BLIP_RATIO));
  if (transportBlips > maxAllowedBlips) {
    const ratio = (transportBlips / totalObservations) * 100;
    return {
      ok: false,
      reason: "transport-blip-ratio",
      detail: `transport blips ${transportBlips}/${totalObservations} (${ratio.toFixed(1)}%) exceeded limit of ${maxAllowedBlips}`,
      totalObservations,
      transportBlips,
    };
  }

  return {
    ok: true,
    reason: "healthy",
    detail: `${totalObservations} observation(s), ${transportBlips} transport blip(s)`,
    totalObservations,
    transportBlips,
  };
};
