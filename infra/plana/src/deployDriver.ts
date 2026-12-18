import type * as Plan from "alchemy/Plan";
import type { StateService } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { relayPublicDomainForStage } from "../../relay/src/deploymentConfig.ts";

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
  },
  "sandbox-wake": {
    name: "sandbox-wake",
    stackName: "PlanaSandboxWake",
    packageDir: "infra/plana",
    entrypoint: "infra/plana/sandboxWake.run.ts",
    // PlanaSandboxImage is replaced whenever sandbox t3.tgz changes (and retained in Daytona).
    defaultAllow: ["replace:PlanaSandboxImage"],
  },
  bedrock: {
    name: "bedrock",
    stackName: "PlanaAiBedrock",
    packageDir: "infra/plana",
    entrypoint: "infra/plana/aiBedrock.run.ts",
    defaultAllow: [],
  },
  "ai-spend": {
    name: "ai-spend",
    stackName: "PlanaAiSpend",
    packageDir: "infra/plana",
    entrypoint: "infra/plana/aiSpend.run.ts",
    defaultAllow: [],
  },
  executor: {
    name: "executor",
    stackName: "PlanaExecutor",
    packageDir: "infra/executor",
    entrypoint: "infra/executor/alchemy.run.ts",
    defaultAllow: [],
  },
  relay: {
    name: "relay",
    stackName: "T3CodeRelay",
    packageDir: "infra/relay",
    entrypoint: "infra/relay/alchemy.run.ts",
    defaultAllow: [],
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

// Matches upstream infra/relay/src/previewStages.ts (`pr-<n>`) plus personal `dev_<user>` stages.
const PR_PREVIEW_STAGE_PATTERN = /^pr-[1-9][0-9]*$/u;
const PERSONAL_DEV_STAGE_PATTERN = /^dev_[a-z0-9][a-z0-9_-]{0,31}$/u;

export const isEphemeralPreviewStage = (stage: string): boolean =>
  PR_PREVIEW_STAGE_PATTERN.test(stage) || PERSONAL_DEV_STAGE_PATTERN.test(stage);

export const assertPreviewStage = (stage: string): void => {
  if (!isEphemeralPreviewStage(stage)) {
    throw new Error(
      `Stage '${stage}' is not an ephemeral preview stage. Use 'pr-<n>' (matches relay PreviewTunnelSweep) or 'dev_<user>'.`,
    );
  }
};

export const previewEnvironment = (stage: string) => {
  assertPreviewStage(stage);
  const policy = `https://plana-policy-api-${stage}.plana-marketing-site.workers.dev`;
  const domain = relayPublicDomainForStage(stage, "planasolutions.ai");
  const relay = `https://${domain}`;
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
    PLANA_POLICY_URL: policy,
    PLANA_BACKUP_CREDENTIALS_URL: `${policy}/v1/sandbox-backup-credentials`,
  };
};

export const resolveStackTarget = (input: string): StackTargetSpec | undefined => {
  const trimmed = input.trim();
  const alias = TARGET_ALIASES[trimmed] ?? TARGET_ALIASES[trimmed.toLowerCase()];
  if (alias !== undefined) return STACK_TARGETS[alias];
  const normalized = trimmed.replaceAll("\\", "/").replace(/^\.\//, "");
  return Object.values(STACK_TARGETS).find(
    (spec) => spec.entrypoint === normalized || spec.entrypoint.endsWith(`/${normalized}`),
  );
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

const serviceUrl = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    return undefined;
  return url.href.replace(/\/+$/, "");
};

export const buildSmokeChecks = (input: {
  readonly target: StackTargetName;
  readonly stage: string;
  readonly outputs: unknown;
  readonly urlOverride?: string | undefined;
}): ReadonlyArray<SmokeCheckSpec> => {
  const { target, stage, outputs, urlOverride } = input;
  const override = serviceUrl(urlOverride);
  if (urlOverride !== undefined && !override)
    throw new Error("--url requires an HTTPS service URL");
  const resolvedUrl = serviceUrl(
    outputs && typeof outputs === "object" && "url" in outputs ? outputs.url : undefined,
  );
  const production = stage === "prod" && override === undefined;

  if (target === "policy") {
    const policyUrl = production
      ? "https://policy.planasolutions.ai"
      : (override ??
        resolvedUrl ??
        (stage === "dev"
          ? "https://plana-policy-api-dev.plana-marketing-site.workers.dev"
          : undefined));
    if (!policyUrl) return [];
    const jwksUrl = production
      ? "https://dashboard.planasolutions.ai/api/plana-auth/jwks"
      : `${policyUrl}/api/plana-auth/jwks`;
    return [
      { label: "Plana Policy /health", url: `${policyUrl}/health`, expect: "health-ok" },
      { label: "Plana Policy JWKS", url: jwksUrl, expect: "jwks-keys" },
    ];
  }

  if (target === "relay") {
    const relayUrl = production
      ? "https://relay.planasolutions.ai"
      : (override ?? (stage === "dev" ? "https://relay-dev.planasolutions.ai" : resolvedUrl));
    if (!relayUrl) return [];
    return [{ label: "T3 Code Relay /health", url: `${relayUrl}/health`, expect: "health-ok" }];
  }

  if (target === "executor") {
    const slug = stage
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "");
    const executorUrl = production
      ? "https://executor-next.planasolutions.ai"
      : (override ?? resolvedUrl ?? `https://executor-${slug}-dev.planasolutions.ai`);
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
  if (expect === "health-ok") {
    return body.includes('"ok"');
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (expect === "json-object") {
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    }
    if (expect === "jwks-keys") {
      if (parsed === null || typeof parsed !== "object" || !("keys" in parsed)) return false;
      const keys = (parsed as { readonly keys?: unknown }).keys;
      return Array.isArray(keys) && keys.length > 0;
    }
  } catch {
    return false;
  }
  return false;
};

const WorkerSnapshotSchema = Schema.Struct({
  logicalId: Schema.String,
  scriptName: Schema.String,
  accountId: Schema.String,
  previousVersionId: Schema.NullOr(Schema.String),
  deployedVersionId: Schema.NullOr(Schema.String),
});

export type WorkerSnapshot = typeof WorkerSnapshotSchema.Type;

const ApplyReceiptSchema = Schema.Struct({
  target: Schema.String,
  stackName: Schema.String,
  stage: Schema.String,
  commitSha: Schema.String,
  appliedAt: Schema.String,
  rolledBack: Schema.optionalKey(Schema.Boolean),
  workers: Schema.Array(WorkerSnapshotSchema),
});

export type ApplyReceipt = typeof ApplyReceiptSchema.Type;

export const encodeApplyReceipt = Schema.encodeSync(Schema.fromJsonString(ApplyReceiptSchema));
export const decodeApplyReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(ApplyReceiptSchema),
);

export const changedWorkers = (workers: ReadonlyArray<WorkerSnapshot>) =>
  workers.filter(
    (worker): worker is WorkerSnapshot & { previousVersionId: string; deployedVersionId: string } =>
      worker.previousVersionId !== null &&
      worker.deployedVersionId !== null &&
      worker.previousVersionId !== worker.deployedVersionId,
  );

// A separate stack output survives ephemeral runners without replacing the service's public output.
export const rollbackStore = (state: StateService, stack: { name: string; stage: string }) => {
  const key = { stack: stack.name + "WorkerRollback", stage: stack.stage };
  return {
    save: (receipt: ApplyReceipt) => {
      const workers = changedWorkers(receipt.workers);
      return workers.length === 0
        ? Effect.void
        : state.setOutput({
            ...key,
            value: encodeApplyReceipt({ ...receipt, workers }),
          });
    },
    load: Effect.map(state.getOutput(key), (value) =>
      value === undefined ? undefined : decodeApplyReceipt(value),
    ),
    outputs: state.getOutput({ stack: stack.name, stage: stack.stage }),
    invalidate: Effect.fn("Rollback.invalidate")(function* (fqn: string, worker: WorkerSnapshot) {
      const resource = { stack: stack.name, stage: stack.stage, fqn };
      const row = yield* state.get(resource);
      if (
        !row ||
        row.kind === "action" ||
        row.resourceType !== "Cloudflare.Worker" ||
        (row.status !== "created" && row.status !== "updated") ||
        row.attr?.accountId !== worker.accountId ||
        (row.attr.workerName ?? row.attr.scriptName) !== worker.scriptName
      ) {
        throw new Error(`Worker state mismatch for ${worker.scriptName}`);
      }
      // Invalidate before changing traffic. Even an interrupted rollback must force a fresh diff.
      const attr = { ...row.attr };
      delete attr.hash;
      delete attr.versionId;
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
  readonly scriptName: string;
  readonly accountId: string;
  readonly action: string;
}

const readAttrString = (attr: unknown, key: string): string | undefined => {
  if (attr === null || typeof attr !== "object" || !(key in attr)) return undefined;
  const value = (attr as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

/** Extracts existing Cloudflare Workers from a native Alchemy plan so live versions can be snapshotted before apply. */
export const extractPlannedWorkers = (
  plan: Pick<Plan.Plan, "resources">,
): ReadonlyArray<PlannedWorkerRef> => {
  const workers: Array<PlannedWorkerRef> = [];
  for (const node of Object.values(plan.resources)) {
    if (
      node.resource.Type !== "Cloudflare.Worker" ||
      node.action === "create" ||
      node.action === "noop"
    )
      continue;
    const state = "state" in node ? node.state : undefined;
    const attr = state && "attr" in state ? state.attr : undefined;
    const scriptName = readAttrString(attr, "workerName") ?? readAttrString(attr, "scriptName");
    const accountId = readAttrString(attr, "accountId");
    if (!scriptName || !accountId) {
      throw new Error(`Cannot identify existing Worker ${node.resource.LogicalId} for rollback`);
    }
    workers.push({
      logicalId: node.resource.LogicalId,
      scriptName,
      accountId,
      action: node.action,
    });
  }
  return workers.toSorted((left, right) => left.logicalId.localeCompare(right.logicalId));
};

/** Selects the primary active version ID (100% or highest-weight entry) from Cloudflare's deployment history. */
export const activeWorkerVersionId = (
  deployments: ReadonlyArray<{
    readonly versions: ReadonlyArray<{ readonly versionId: string; readonly percentage: number }>;
  }>,
): string | null => {
  const latest = deployments[0];
  if (!latest || latest.versions.length === 0) return null;
  const primary = [...latest.versions].toSorted(
    (left, right) => right.percentage - left.percentage,
  )[0];
  return primary?.versionId ?? null;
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
    | "transport-blip-ratio";
  readonly detail: string;
  readonly totalObservations: number;
  readonly transportBlips: number;
}

const MAX_TRANSPORT_BLIP_RATIO = 0.05;

/**
 * Evaluates a sequence of post-deploy watch cycles.
 * Real non-2xx / invalid-body HTTP responses fail immediately on the first observed cycle;
 * transient transport blips tolerate isolated hiccups up to 5% total observations, but fail on
 * two consecutive unreachable cycles or two consecutive transport failures on the same route.
 */
export const evaluateWatchCycles = (
  cycles: ReadonlyArray<ReadonlyArray<WatchObservation>>,
): WatchVerdict => {
  let totalObservations = 0;
  let transportBlips = 0;
  let unreachableStreak = 0;
  const routeBlipStreak = new Map<string, number>();

  for (const cycle of cycles) {
    if (cycle.length === 0) continue;
    let cycleUnreachable = true;
    for (const obs of cycle) {
      totalObservations++;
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

  const ratio = totalObservations === 0 ? 0 : transportBlips / totalObservations;
  if (ratio > MAX_TRANSPORT_BLIP_RATIO) {
    return {
      ok: false,
      reason: "transport-blip-ratio",
      detail: `transport blip ratio ${(ratio * 100).toFixed(1)}% (${transportBlips}/${totalObservations}) exceeded 5.0% limit`,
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
