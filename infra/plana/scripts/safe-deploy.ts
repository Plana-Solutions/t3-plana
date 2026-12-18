#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone operational deploy driver.
// Unified Alchemy deploy driver for Plana stacks (policy, sandbox-wake, bedrock, ai-spend,
// executor, relay): enforces clean-main on prod, blocks unapproved destructive plans, records
// Worker version receipts, runs built-in smoke checks, and supports rollback + preview lifecycles.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as CloudflareWorkers from "@distilled.cloud/cloudflare/workers";
import * as Alchemist from "alchemy/Alchemist";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import {
  activeWorkerVersionId,
  assertPreviewStage,
  assertProdGitState,
  buildSmokeChecks,
  decodeApplyReceipt,
  encodeApplyReceipt,
  extractPlannedWorkers,
  PREVIEW_DEPLOY_ORDER,
  PREVIEW_DESTROY_ORDER,
  resolveStackTarget,
  verifySmokeBody,
  type ApplyReceipt,
  type SmokeCheckSpec,
  type StackTargetName,
  type StackTargetSpec,
  type WorkerSnapshot,
} from "../src/deployDriver.ts";
import { classifyPlan, formatPlanViolations } from "../src/planPolicy.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const RECEIPTS_ROOT = NodePath.join(REPO_ROOT, "infra/plana/.alchemy/receipts");

type DriverMode = "deploy" | "rollback" | "preview" | "preview-destroy";

interface CliArgs {
  readonly mode: DriverMode;
  readonly target: StackTargetSpec | undefined;
  readonly customEntrypoint: string | undefined;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly skipGitCheck: boolean;
  readonly skipSmoke: boolean;
  readonly skipBuild: boolean;
  readonly autoRollback: boolean;
  readonly allow: ReadonlyArray<string>;
}

const USAGE = [
  "Usage:",
  "  safe-deploy.ts <target|entrypoint> --stage <stage> [--dry-run] [--force] [--allow <kind:target>] [--skip-git-check] [--skip-smoke] [--skip-build] [--no-auto-rollback]",
  "  safe-deploy.ts rollback <target> --stage <stage> [--dry-run] [--skip-smoke]",
  "  safe-deploy.ts preview --stage <pr-N|dev_user> [--dry-run] [--force] [--allow <kind:target>] [--skip-smoke] [--skip-build]",
  "  safe-deploy.ts preview-destroy --stage <pr-N|dev_user> [--dry-run]",
  "Targets: policy | sandbox-wake | bedrock | ai-spend | executor | relay",
].join("\n");

const printLine = (message: string) => {
  console.log(message);
};

const printError = (message: string) => {
  console.error(message);
};

const parseArgs = (argv: ReadonlyArray<string>): CliArgs => {
  let mode: DriverMode = "deploy";
  const positional: Array<string> = [];
  let stage: string | undefined;
  let dryRun = false;
  let force = false;
  let skipGitCheck = false;
  let skipSmoke = false;
  let skipBuild = false;
  let autoRollback = true;
  const allow: Array<string> = [];

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === "--stage") {
      stage = argv[++index];
    } else if (token.startsWith("--stage=")) {
      stage = token.slice("--stage=".length);
    } else if (token === "--dry-run") {
      dryRun = true;
    } else if (token === "--force") {
      force = true;
    } else if (token === "--skip-git-check") {
      skipGitCheck = true;
    } else if (token === "--skip-smoke") {
      skipSmoke = true;
    } else if (token === "--skip-build") {
      skipBuild = true;
    } else if (token === "--no-auto-rollback") {
      autoRollback = false;
    } else if (token === "--allow") {
      const value = argv[++index];
      if (value) {
        allow.push(
          ...value
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean),
        );
      }
    } else if (token.startsWith("--allow=")) {
      allow.push(
        ...token
          .slice("--allow=".length)
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      );
    } else if (!token.startsWith("-")) {
      positional.push(token);
    } else {
      throw new Error(`Unknown option: ${token}\n${USAGE}`);
    }
  }

  let targetInput: string | undefined;
  const first = positional[0];
  if (first === "rollback" || first === "preview" || first === "preview-destroy") {
    mode = first;
    targetInput = positional[1];
  } else if (first === "deploy" || first === "plan") {
    mode = "deploy";
    if (first === "plan") dryRun = true;
    targetInput = positional[1];
  } else {
    targetInput = first;
  }

  if (!stage?.trim()) {
    throw new Error(`Missing --stage.\n${USAGE}`);
  }

  if (mode === "preview" || mode === "preview-destroy") {
    return {
      mode,
      target: undefined,
      customEntrypoint: undefined,
      stage: stage.trim(),
      dryRun,
      force,
      skipGitCheck,
      skipSmoke,
      skipBuild,
      autoRollback,
      allow,
    };
  }

  const resolvedInput = targetInput ?? "policy";
  const target = resolveStackTarget(resolvedInput);
  if (mode === "rollback" && target === undefined) {
    throw new Error(`Unknown rollback target '${resolvedInput}'.\n${USAGE}`);
  }

  return {
    mode,
    target,
    customEntrypoint:
      target === undefined ? NodePath.resolve(process.cwd(), resolvedInput) : undefined,
    stage: stage.trim(),
    dryRun,
    force,
    skipGitCheck,
    skipSmoke,
    skipBuild,
    autoRollback,
    allow,
  };
};

const runGit = (gitArgs: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", gitArgs, { cwd: REPO_ROOT, encoding: "utf8" }).trim();

const readGitHeadSha = (): string => {
  try {
    return runGit(["rev-parse", "HEAD"]);
  } catch {
    return "unknown";
  }
};

const verifyProdGitState = () => {
  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const headSha = runGit(["rev-parse", "HEAD"]);
  const originMainSha = runGit(["ls-remote", "--exit-code", "origin", "refs/heads/main"]).split(
    /\s+/,
  )[0]!;
  const dirty = runGit(["status", "--porcelain"]).length > 0;
  assertProdGitState({ branch, headSha, originMainSha, dirty });
};

const receiptPathFor = (targetName: string, stage: string): string =>
  NodePath.join(RECEIPTS_ROOT, targetName, `${stage}.json`);

const saveReceipt = (receipt: ApplyReceipt) => {
  const filePath = receiptPathFor(receipt.target, receipt.stage);
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, `${encodeApplyReceipt(receipt)}\n`);
  printLine(`Receipt written to ${NodePath.relative(REPO_ROOT, filePath)}`);
};

const loadReceipt = (targetName: StackTargetName, stage: string): ApplyReceipt => {
  const filePath = receiptPathFor(targetName, stage);
  if (!NodeFS.existsSync(filePath)) {
    throw new Error(
      `No apply receipt found at ${NodePath.relative(REPO_ROOT, filePath)}. Deploy '${targetName}' (${stage}) via safe-deploy first.`,
    );
  }
  return decodeApplyReceipt(NodeFS.readFileSync(filePath, "utf8"));
};

const printSummary = (snapshot: Alchemist.StackPlan, stage: string) => {
  const { summary } = snapshot;
  const parts: Array<string> = [];
  if (summary.create > 0) parts.push(`${summary.create} to create`);
  if (summary.update > 0) parts.push(`${summary.update} to update`);
  if (summary.replace > 0) parts.push(`${summary.replace} to replace`);
  if (summary.delete > 0) parts.push(`${summary.delete} to delete`);
  if (summary.orphaned > 0) parts.push(`${summary.orphaned} orphaned`);
  printLine(
    `Plan (${snapshot.stack.name}/${stage}): ${parts.length > 0 ? parts.join(", ") : "no changes"}`,
  );
  for (const item of Object.values(snapshot.native.resources)) {
    printLine(`  [${item.resource.FQN}] ${item.action}`);
    for (const binding of item.bindings) {
      if (binding.action !== "noop") {
        printLine(
          `  [${item.resource.FQN}/${binding.sid}] ${binding.action === "delete" ? "unbind" : binding.action}`,
        );
      }
    }
  }
  for (const deletion of Object.values(snapshot.native.deletions)) {
    if (!deletion) continue;
    printLine(`  [${deletion.resource.FQN}] ${deletion.action}`);
  }
};

const printClassification = (
  classification: ReturnType<typeof classifyPlan>,
  dryRun: boolean,
): boolean => {
  if (classification.allowlisted.length > 0) {
    printLine("Allowlisted destructive changes:");
    for (const entry of classification.allowlisted) {
      printLine(`  - [${entry.kind}] ${entry.detail}`);
    }
  }
  if (!classification.allowed) {
    printError(formatPlanViolations(classification.violations));
    process.exitCode = 1;
    return false;
  }
  if (dryRun) {
    printLine("Plan policy check passed (dry-run; nothing applied).");
    return false;
  }
  return true;
};

const printOutputs = (outputs: unknown) => {
  if (outputs !== undefined) {
    printLine(JSON.stringify(outputs, null, 2));
  }
};

const fetchActiveWorkerVersion = (
  snapshot: Alchemist.StackPlan,
  accountId: string,
  scriptName: string,
): Effect.Effect<string | null> =>
  CloudflareWorkers.listScriptDeployments({ accountId, scriptName, perPage: 1 }).pipe(
    Effect.map((response) => activeWorkerVersionId(response.deployments)),
    // Provide the built stack context so Cloudflare credentials & HttpClient match the stack.
    Effect.provideContext(snapshot.context as never),
    Effect.orElseSucceed(() => null),
  );

// Poll Cloudflare deployment history until an updated Worker reports a live version distinct
// from the pre-apply version (bounded backoff, max 24s).
const waitForDeployedWorkerVersion = Effect.fn("SafeDeploy.waitForWorkerVersion")(function* (
  snapshot: Alchemist.StackPlan,
  worker: {
    readonly accountId: string;
    readonly scriptName: string;
    readonly action: string;
  },
  previousVersionId: string | null,
) {
  const expectsNewVersion =
    (worker.action === "update" || worker.action === "create") && previousVersionId !== null;
  const maxAttempts = expectsNewVersion ? 12 : 1;
  let latest: string | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    latest = yield* fetchActiveWorkerVersion(snapshot, worker.accountId, worker.scriptName);
    if (!expectsNewVersion || (latest !== null && latest !== previousVersionId)) {
      return latest;
    }
    if (attempt < maxAttempts) {
      yield* Effect.sleep("2 seconds");
    }
  }
  return latest;
});

const applyWorkerRollbacks = Effect.fn("SafeDeploy.applyWorkerRollbacks")(function* (
  snapshot: Alchemist.StackPlan,
  workers: ReadonlyArray<WorkerSnapshot & { readonly previousVersionId: string }>,
  reason: string,
) {
  for (const worker of workers) {
    printLine(`Rolling back ${worker.scriptName} to version ${worker.previousVersionId}...`);
    yield* CloudflareWorkers.createScriptDeployment({
      accountId: worker.accountId,
      scriptName: worker.scriptName,
      strategy: "percentage",
      force: true,
      versions: [{ versionId: worker.previousVersionId, percentage: 100 }],
      annotations: { workersMessage: reason },
    }).pipe(Effect.provideContext(snapshot.context as never));
    printLine(`Rolled back ${worker.scriptName} to ${worker.previousVersionId}.`);
  }
});

const packSandboxTarballIfNeeded = (force: boolean) => {
  const scriptPath = NodePath.join(REPO_ROOT, "infra/plana/scripts/pack-sandbox-t3.ts");
  NodeChildProcess.execFileSync(process.execPath, force ? [scriptPath, "--force"] : [scriptPath], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
};

const runSmokeCheckOnce = Effect.fn("SafeDeploy.smokeCheckOnce")(function* (check: SmokeCheckSpec) {
  const client = yield* HttpClient.HttpClient;
  return yield* client.get(check.url).pipe(
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.map((body) => {
          if (response.status < 200 || response.status >= 300) return `HTTP ${response.status}`;
          if (!verifySmokeBody(check.expect, body)) {
            return `unexpected response body (${body.slice(0, 120)})`;
          }
          return null;
        }),
      ),
    ),
    Effect.catch((error) => Effect.succeed(error instanceof Error ? error.message : String(error))),
  );
});

const runSmokeChecks = Effect.fn("SafeDeploy.smokeChecks")(function* (
  checks: ReadonlyArray<SmokeCheckSpec>,
  rollbackHint?: string,
) {
  for (const check of checks) {
    let lastError: string | null = "not attempted";
    for (let attempt = 1; attempt <= 5; attempt++) {
      lastError = yield* runSmokeCheckOnce(check);
      if (lastError === null) break;
      if (attempt < 5) {
        yield* Effect.sleep("2 seconds");
      }
    }
    if (lastError !== null) {
      printError(`Smoke check failed for ${check.label} (${check.url}): ${lastError}`);
      if (rollbackHint) {
        printError(`To roll back immediately, run: ${rollbackHint}`);
      }
      process.exitCode = 1;
      return false;
    }
    printLine(`Smoke check passed: ${check.label} (${check.url})`);
  }
  return true;
});

const withWorkingDir = <A, E, R>(
  dir: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.cwd();
      process.chdir(dir);
      return previous;
    }),
    () => effect,
    (previous) => Effect.sync(() => process.chdir(previous)),
  );

const deploySingleStack = (input: {
  readonly target: StackTargetSpec | undefined;
  readonly customEntrypoint: string | undefined;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly skipSmoke: boolean;
  readonly skipBuild: boolean;
  readonly autoRollback: boolean;
  readonly allow: ReadonlyArray<string>;
}) => {
  const entrypoint = input.target
    ? NodePath.join(REPO_ROOT, input.target.entrypoint)
    : input.customEntrypoint!;
  const workingDir = input.target
    ? NodePath.join(REPO_ROOT, input.target.packageDir)
    : NodePath.dirname(entrypoint);
  const mergedAllow = [...(input.target?.defaultAllow ?? []), ...input.allow];

  if (!input.dryRun && !input.skipBuild && input.target?.name === "sandbox-wake") {
    packSandboxTarballIfNeeded(input.force);
  }

  return withWorkingDir(
    workingDir,
    Effect.gen(function* () {
      const stack = yield* Alchemist.importStack(entrypoint);
      const snapshot = yield* Alchemist.plan({
        stack,
        stage: input.stage,
        operation: "deploy",
        force: input.force,
        stateAccess: input.dryRun ? "read-only" : "read-write",
        updateStateStore: !input.dryRun,
      });

      printSummary(snapshot, input.stage);

      const shouldApply = printClassification(
        classifyPlan(snapshot.native, mergedAllow),
        input.dryRun,
      );
      if (!shouldApply) return process.exitCode !== 1;

      const plannedWorkers = extractPlannedWorkers(snapshot.native);
      const previousVersions = new Map<string, string | null>();
      for (const worker of plannedWorkers) {
        previousVersions.set(
          worker.logicalId,
          yield* fetchActiveWorkerVersion(snapshot, worker.accountId, worker.scriptName),
        );
      }

      const outputs = yield* Alchemist.apply(snapshot);
      printOutputs(outputs);

      const snapshots: Array<WorkerSnapshot> = [];
      for (const worker of plannedWorkers) {
        const previousVersionId = previousVersions.get(worker.logicalId) ?? null;
        const deployedVersionId = yield* waitForDeployedWorkerVersion(
          snapshot,
          worker,
          previousVersionId,
        );
        snapshots.push({
          logicalId: worker.logicalId,
          scriptName: worker.scriptName,
          accountId: worker.accountId,
          previousVersionId,
          deployedVersionId,
        });
      }

      const now = yield* DateTime.now;
      const commitSha = readGitHeadSha();
      const baseReceipt: ApplyReceipt | undefined = input.target
        ? {
            target: input.target.name,
            stackName: snapshot.stack.name,
            stage: input.stage,
            commitSha,
            appliedAt: DateTime.formatIso(now),
            workers: snapshots,
          }
        : undefined;
      if (baseReceipt) {
        saveReceipt(baseReceipt);
      }

      if (!input.skipSmoke && input.target) {
        const checks = buildSmokeChecks({
          target: input.target.name,
          stage: input.stage,
          outputs,
        });
        const rollbackWorkers = snapshots.filter(
          (entry): entry is WorkerSnapshot & { readonly previousVersionId: string } =>
            entry.previousVersionId !== null,
        );
        const rollbackHint =
          rollbackWorkers.length > 0
            ? `vp run --filter t3code-plana-policy deploy:rollback ${input.target.name} --stage ${input.stage}`
            : undefined;
        const healthy = yield* runSmokeChecks(checks, rollbackHint).pipe(
          Effect.provide(FetchHttpClient.layer),
        );
        if (!healthy && input.autoRollback && rollbackWorkers.length > 0) {
          printError("Post-deploy smoke check failed — triggering automatic Worker rollback...");
          yield* applyWorkerRollbacks(
            snapshot,
            rollbackWorkers,
            `Auto-rollback ${input.target.name}/${input.stage} after failed smoke check (${commitSha.slice(0, 10)})`,
          );
          if (baseReceipt) {
            saveReceipt({ ...baseReceipt, rolledBack: true });
          }
          yield* runSmokeChecks(checks).pipe(Effect.provide(FetchHttpClient.layer));
          process.exitCode = 1;
          return false;
        }
        return healthy;
      }

      return true;
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
};

const destroyPreviewStack = (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
  readonly dryRun: boolean;
}) => {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);

  return withWorkingDir(
    workingDir,
    Effect.gen(function* () {
      const stack = yield* Alchemist.importStack(entrypoint);
      const snapshot = yield* Alchemist.plan({
        stack,
        stage: input.stage,
        operation: "destroy",
        stateAccess: input.dryRun ? "read-only" : "read-write",
        updateStateStore: !input.dryRun,
      });
      printSummary(snapshot, input.stage);
      if (input.dryRun) return;
      if (!Alchemist.hasChanges(snapshot)) return;
      yield* Alchemist.apply(snapshot);
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
};

const rollbackTarget = Effect.fn("SafeDeploy.rollbackTarget")(function* (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly skipSmoke: boolean;
}) {
  const receipt = loadReceipt(input.target.name, input.stage);
  const rollbackWorkers = receipt.workers.filter(
    (worker): worker is WorkerSnapshot & { readonly previousVersionId: string } =>
      worker.previousVersionId !== null,
  );
  if (rollbackWorkers.length === 0) {
    throw new Error(
      `Receipt for ${input.target.name}/${input.stage} has no previous Worker version IDs to roll back to.`,
    );
  }
  if (input.dryRun) {
    printLine(
      `Dry-run rollback for ${input.target.name}/${input.stage} (receipt from ${receipt.appliedAt}, commit ${receipt.commitSha.slice(0, 10)}):`,
    );
    for (const worker of rollbackWorkers) {
      printLine(
        `  - ${worker.scriptName}: ${worker.deployedVersionId ?? "current"} -> ${worker.previousVersionId}`,
      );
    }
    return;
  }

  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);

  yield* withWorkingDir(
    workingDir,
    Effect.gen(function* () {
      const stack = yield* Alchemist.importStack(entrypoint);
      const snapshot = yield* Alchemist.plan({
        stack,
        stage: input.stage,
        operation: "deploy",
        stateAccess: "read-only",
        updateStateStore: false,
      });
      yield* applyWorkerRollbacks(
        snapshot,
        rollbackWorkers,
        `Rollback ${input.target.name}/${input.stage} from ${receipt.commitSha.slice(0, 10)}`,
      );

      if (!input.skipSmoke) {
        const checks = buildSmokeChecks({
          target: input.target.name,
          stage: input.stage,
          outputs: undefined,
        });
        yield* runSmokeChecks(checks).pipe(Effect.provide(FetchHttpClient.layer));
      }
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
});

const run = Effect.gen(function* () {
  const args = parseArgs(process.argv.slice(2));

  if (args.mode === "deploy" && args.stage === "prod" && !args.dryRun && !args.skipGitCheck) {
    verifyProdGitState();
  }

  if (args.mode === "rollback") {
    yield* rollbackTarget({
      target: args.target!,
      stage: args.stage,
      dryRun: args.dryRun,
      skipSmoke: args.skipSmoke,
    });
    return;
  }

  if (args.mode === "preview") {
    assertPreviewStage(args.stage);
    for (const targetName of PREVIEW_DEPLOY_ORDER) {
      const target = resolveStackTarget(targetName)!;
      printLine(`\n=== Preview deploy: ${target.name} (${args.stage}) ===`);
      const ok = yield* deploySingleStack({
        target,
        customEntrypoint: undefined,
        stage: args.stage,
        dryRun: args.dryRun,
        force: args.force,
        skipSmoke: args.skipSmoke,
        skipBuild: args.skipBuild,
        autoRollback: args.autoRollback,
        allow: args.allow,
      });
      if (!ok) return;
    }
    return;
  }

  if (args.mode === "preview-destroy") {
    assertPreviewStage(args.stage);
    for (const targetName of PREVIEW_DESTROY_ORDER) {
      const target = resolveStackTarget(targetName)!;
      printLine(`\n=== Preview destroy: ${target.name} (${args.stage}) ===`);
      yield* destroyPreviewStack({ target, stage: args.stage, dryRun: args.dryRun });
    }
    return;
  }

  yield* deploySingleStack({
    target: args.target,
    customEntrypoint: args.customEntrypoint,
    stage: args.stage,
    dryRun: args.dryRun,
    force: args.force,
    skipSmoke: args.skipSmoke,
    skipBuild: args.skipBuild,
    autoRollback: args.autoRollback,
    allow: args.allow,
  });
});

await Effect.runPromise(run);
