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
import { ReadOnlyStateAccess, State } from "alchemy/State";
import * as Clock from "effect/Clock";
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
  changedWorkers,
  rollbackStore,
  evaluateWatchCycles,
  extractPlannedWorkers,
  isEphemeralPreviewStage,
  previewEnvironment,
  PREVIEW_DEPLOY_ORDER,
  PREVIEW_DESTROY_ORDER,
  resolveStackTarget,
  verifySmokeBody,
  type ApplyReceipt,
  type SmokeCheckSpec,
  type StackTargetName,
  type StackTargetSpec,
  type WatchObservation,
  type WorkerSnapshot,
} from "../src/deployDriver.ts";
import { classifyPlan, formatPlanViolations } from "../src/planPolicy.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const RECEIPTS_ROOT = NodePath.join(REPO_ROOT, "infra/plana/.alchemy/receipts");

type DriverMode = "deploy" | "rollback" | "preview" | "preview-destroy" | "drift" | "watch";

interface CliArgs {
  readonly mode: DriverMode;
  readonly target: StackTargetSpec | undefined;
  readonly customEntrypoint: string | undefined;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly detectDrift: boolean;
  readonly skipGitCheck: boolean;
  readonly skipSmoke: boolean;
  readonly skipBuild: boolean;
  readonly autoRollback: boolean;
  readonly watchSeconds: number;
  readonly intervalSeconds: number;
  readonly urlOverride: string | undefined;
  readonly allow: ReadonlyArray<string>;
}

const USAGE = [
  "Usage:",
  "  safe-deploy.ts <target|entrypoint> --stage <stage> [--dry-run] [--force] [--detect-drift] [--watch <sec>] [--allow <kind:target>] [--skip-git-check] [--skip-smoke] [--skip-build] [--no-auto-rollback]",
  "  safe-deploy.ts drift <target> --stage <stage>",
  "  safe-deploy.ts watch <target> --stage <stage> [--duration <sec>] [--interval <sec>] [--url <https://...>]",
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

const parsePositiveInt = (raw: string | undefined, flag: string): number => {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer (got '${raw ?? ""}').`);
  }
  return value;
};

const parseArgs = (argv: ReadonlyArray<string>): CliArgs => {
  let mode: DriverMode = "deploy";
  const positional: Array<string> = [];
  let stage: string | undefined;
  let dryRun = false;
  let force = false;
  let detectDrift = false;
  let skipGitCheck = false;
  let skipSmoke = false;
  let skipBuild = false;
  let autoRollback = true;
  let watchSeconds = 0;
  let intervalSeconds = 5;
  let urlOverride: string | undefined;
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
    } else if (token === "--detect-drift") {
      detectDrift = true;
    } else if (token === "--skip-git-check") {
      skipGitCheck = true;
    } else if (token === "--skip-smoke") {
      skipSmoke = true;
    } else if (token === "--skip-build") {
      skipBuild = true;
    } else if (token === "--no-auto-rollback") {
      autoRollback = false;
    } else if (token === "--watch" || token === "--duration") {
      watchSeconds = parsePositiveInt(argv[++index], token);
    } else if (token.startsWith("--watch=")) {
      watchSeconds = parsePositiveInt(token.slice("--watch=".length), "--watch");
    } else if (token.startsWith("--duration=")) {
      watchSeconds = parsePositiveInt(token.slice("--duration=".length), "--duration");
    } else if (token === "--interval") {
      intervalSeconds = parsePositiveInt(argv[++index], "--interval");
    } else if (token.startsWith("--interval=")) {
      intervalSeconds = parsePositiveInt(token.slice("--interval=".length), "--interval");
    } else if (token === "--url") {
      urlOverride = argv[++index] ?? "";
    } else if (token.startsWith("--url=")) {
      urlOverride = token.slice("--url=".length);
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
  if (
    first === "rollback" ||
    first === "preview" ||
    first === "preview-destroy" ||
    first === "drift" ||
    first === "watch"
  ) {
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

  if (mode === "watch" && watchSeconds === 0) {
    watchSeconds = 60;
  }

  if (mode === "preview" || mode === "preview-destroy") {
    return {
      mode,
      target: undefined,
      customEntrypoint: undefined,
      stage: stage.trim(),
      dryRun,
      force,
      detectDrift,
      skipGitCheck,
      skipSmoke,
      skipBuild,
      autoRollback,
      watchSeconds,
      intervalSeconds,
      urlOverride,
      allow,
    };
  }

  const resolvedInput = targetInput ?? "policy";
  const target = resolveStackTarget(resolvedInput);
  if ((mode === "rollback" || mode === "drift" || mode === "watch") && target === undefined) {
    throw new Error(`Unknown ${mode} target '${resolvedInput}'.\n${USAGE}`);
  }

  return {
    mode,
    target,
    customEntrypoint:
      target === undefined ? NodePath.resolve(process.cwd(), resolvedInput) : undefined,
    stage: stage.trim(),
    dryRun,
    force,
    detectDrift,
    skipGitCheck,
    skipSmoke,
    skipBuild,
    autoRollback,
    watchSeconds,
    intervalSeconds,
    urlOverride,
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

const receiptsFor = (snapshot: Alchemist.StackPlan) =>
  Effect.flatten(State).pipe(
    Effect.provide(snapshot.context),
    Effect.map((state) => rollbackStore(state, snapshot.stack)),
  );

const loadLegacyReceipt = (targetName: StackTargetName, stage: string): ApplyReceipt => {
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
) =>
  CloudflareWorkers.listScriptDeployments({ accountId, scriptName, perPage: 1 }).pipe(
    Effect.map((response) => activeWorkerVersionId(response.deployments)),
    // Provide the built stack context so Cloudflare credentials & HttpClient match the stack.
    Effect.provideContext(snapshot.context as never),
    Effect.timeout("10 seconds"),
  );

const captureWorkerVersions = Effect.fn("SafeDeploy.captureWorkerVersions")(function* (
  snapshot: Alchemist.StackPlan,
) {
  const workers = [];
  for (const worker of extractPlannedWorkers(snapshot.native)) {
    const previousVersionId = yield* fetchActiveWorkerVersion(
      snapshot,
      worker.accountId,
      worker.scriptName,
    );
    if (!previousVersionId) throw new Error(`No active rollback version for ${worker.scriptName}`);
    workers.push({ ...worker, previousVersionId });
  }
  return workers;
});

const waitForDeployedWorkerVersion = Effect.fn("SafeDeploy.waitForWorkerVersion")(function* (
  snapshot: Alchemist.StackPlan,
  worker: {
    readonly accountId: string;
    readonly scriptName: string;
    readonly previousVersionId: string;
  },
) {
  for (let attempt = 1; attempt <= 12; attempt++) {
    // Only post-apply readback is best effort. A transient failure must not skip smoke checks.
    const latest = yield* fetchActiveWorkerVersion(
      snapshot,
      worker.accountId,
      worker.scriptName,
    ).pipe(Effect.orElseSucceed(() => null));
    if (latest && latest !== worker.previousVersionId) return latest;
    if (attempt < 12) yield* Effect.sleep("2 seconds");
  }
  return null;
});

const applyWorkerRollbacks = Effect.fn("SafeDeploy.applyWorkerRollbacks")(function* (
  snapshot: Alchemist.StackPlan,
  workers: ReadonlyArray<WorkerSnapshot & { readonly previousVersionId: string }>,
  reason: string,
) {
  const receipts = yield* receiptsFor(snapshot);
  const pending = [];
  for (const worker of workers) {
    const node = Object.values(snapshot.native.resources).find(
      ({ resource }) =>
        resource.Type === "Cloudflare.Worker" && resource.LogicalId === worker.logicalId,
    );
    const live = yield* fetchActiveWorkerVersion(snapshot, worker.accountId, worker.scriptName);
    // A previous attempt may have restored only part of a multi-Worker release.
    if (live === worker.previousVersionId) continue;
    if (!node || !live || live !== worker.deployedVersionId) {
      throw new Error(`Stale or unverifiable rollback receipt for ${worker.scriptName}`);
    }
    pending.push({ worker, fqn: node.resource.FQN });
  }
  if (!pending.length) throw new Error("All Workers are already at the rollback versions.");
  for (const { worker, fqn } of pending) {
    yield* receipts.invalidate(fqn, worker);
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

const probe = Effect.fn("SafeDeploy.probe")(function* (check: SmokeCheckSpec) {
  const client = yield* HttpClient.HttpClient;
  return yield* client.get(check.url).pipe(
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.map((body): WatchObservation => {
          const status = response.status;
          const route = check.label;
          if (status < 200 || status >= 300)
            return { route, kind: "http-error", status, detail: `HTTP ${status}` };
          if (!verifySmokeBody(check.expect, body))
            return { route, kind: "http-error", status, detail: "unexpected response body" };
          return { route, kind: "ok", status };
        }),
      ),
    ),
    Effect.timeout("5 seconds"),
    Effect.catch((error) =>
      Effect.succeed({
        route: check.label,
        kind: "transport-blip" as const,
        detail: error.message,
      }),
    ),
  );
});

const runSmokeChecks = Effect.fn("SafeDeploy.smokeChecks")(function* (
  checks: ReadonlyArray<SmokeCheckSpec>,
  rollbackHint?: string,
) {
  for (const check of checks) {
    let lastError: string | null = "not attempted";
    for (let attempt = 1; attempt <= 5; attempt++) {
      const result = yield* probe(check);
      lastError = result.kind === "ok" ? null : result.detail;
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

const runWatchProbe = Effect.fn("SafeDeploy.watchProbe")(function* (check: SmokeCheckSpec) {
  let result = yield* probe(check);
  for (const delay of ["250 millis", "500 millis"] as const) {
    if (result.kind !== "transport-blip") break;
    yield* Effect.sleep(delay);
    result = yield* probe(check);
  }
  return result;
});

const runPostDeployWatch = Effect.fn("SafeDeploy.watch")(function* (input: {
  readonly checks: ReadonlyArray<SmokeCheckSpec>;
  readonly durationSeconds: number;
  readonly intervalSeconds: number;
}) {
  if (input.checks.length === 0) {
    printError("No public watch routes available. Check the stage and deployed service URL.");
    process.exitCode = 1;
    return false;
  }
  const totalCycles = Math.max(1, Math.ceil(input.durationSeconds / input.intervalSeconds));
  printLine(
    `Watching ${input.checks.length} route(s) for ${input.durationSeconds}s (${totalCycles} cycle(s), every ${input.intervalSeconds}s)...`,
  );
  const cycles: Array<ReadonlyArray<WatchObservation>> = [];
  const started = yield* Clock.currentTimeMillis;
  for (let index = 0; index < totalCycles; index++) {
    const deadline =
      started + Math.min(input.durationSeconds, (index + 1) * input.intervalSeconds) * 1000;
    const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
    const observations = yield* Effect.forEach(
      input.checks,
      (check) =>
        runWatchProbe(check).pipe(
          Effect.timeoutOrElse({
            duration: remaining,
            orElse: () =>
              Effect.succeed({
                route: check.label,
                kind: "transport-blip" as const,
                detail: "watch interval expired",
              }),
          }),
        ),
      { concurrency: 2 },
    );
    cycles.push(observations);
    const interim = evaluateWatchCycles(cycles);
    if (!interim.ok && interim.reason !== "transport-blip-ratio") {
      printError(`Watch failed (${interim.reason}): ${interim.detail}`);
      process.exitCode = 1;
      return false;
    }
    if (index + 1 < totalCycles) {
      const delay = deadline - (yield* Clock.currentTimeMillis);
      if (delay > 0) yield* Effect.sleep(delay);
    }
  }
  const finalVerdict = evaluateWatchCycles(cycles);
  if (!finalVerdict.ok) {
    printError(`Watch failed (${finalVerdict.reason}): ${finalVerdict.detail}`);
    process.exitCode = 1;
    return false;
  }
  printLine(`Watch passed: ${finalVerdict.detail}`);
  return true;
});

const scanTargetDrift = Effect.fn("SafeDeploy.drift")(function* (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
}) {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);

  return yield* withWorkingDir(
    workingDir,
    Effect.gen(function* () {
      const stack = yield* Alchemist.importStack(entrypoint);
      const scan = yield* Alchemist.Drift.scan({
        stack,
        stage: input.stage,
        stateAccess: "read-only",
        updateStateStore: false,
      });
      printLine(
        `Drift scan (${scan.stack.name}/${scan.stack.stage}): ${scan.resources.length} resource(s) checked`,
      );
      for (const resource of scan.resources) {
        const note = resource.reason ? ` — ${resource.reason}` : "";
        printLine(`  [${resource.logicalId}] ${resource.status} (${resource.resourceType})${note}`);
      }
      const drifted = Alchemist.Drift.hasDrift(scan);
      const unchecked = Alchemist.Drift.hasUnchecked(scan);
      if (drifted || unchecked) {
        printError(
          `Drift detected on ${scan.stack.name}/${scan.stack.stage}: drifted=${drifted}, unstable=${unchecked}.`,
        );
        process.exitCode = 1;
        return false;
      }
      printLine(`Drift scan clean: ${scan.stack.name}/${scan.stack.stage} is in sync.`);
      return true;
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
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
  readonly detectDrift: boolean;
  readonly skipSmoke: boolean;
  readonly skipBuild: boolean;
  readonly autoRollback: boolean;
  readonly watchSeconds: number;
  readonly intervalSeconds: number;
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

  return Effect.gen(function* () {
    if (input.detectDrift && input.target) {
      const clean = yield* scanTargetDrift({ target: input.target, stage: input.stage });
      if (!clean) return false;
    }

    return yield* withWorkingDir(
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

        const plannedWorkers = yield* captureWorkerVersions(snapshot);

        const outputs = yield* Alchemist.apply(snapshot);
        printOutputs(outputs);

        const snapshots: Array<WorkerSnapshot> = [];
        for (const worker of plannedWorkers) {
          const deployedVersionId = yield* waitForDeployedWorkerVersion(snapshot, worker).pipe(
            Effect.timeoutOrElse({ duration: "24 seconds", orElse: () => Effect.succeed(null) }),
          );
          snapshots.push({
            logicalId: worker.logicalId,
            scriptName: worker.scriptName,
            accountId: worker.accountId,
            previousVersionId: worker.previousVersionId,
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
          yield* (yield* receiptsFor(snapshot)).save(baseReceipt);
        }

        if (!input.skipSmoke && input.target) {
          const checks = buildSmokeChecks({
            target: input.target.name,
            stage: input.stage,
            outputs,
          });
          const rollbackWorkers = changedWorkers(snapshots);
          const rollbackHint =
            rollbackWorkers.length > 0
              ? `vp run --filter t3code-plana-policy deploy:rollback ${input.target.name} --stage ${input.stage}`
              : undefined;
          let healthy = yield* runSmokeChecks(checks, rollbackHint).pipe(
            Effect.provide(FetchHttpClient.layer),
          );
          const publicService =
            input.target.name === "policy" ||
            input.target.name === "relay" ||
            input.target.name === "executor";
          if (healthy && input.watchSeconds > 0 && publicService) {
            healthy = yield* runPostDeployWatch({
              checks,
              durationSeconds: input.watchSeconds,
              intervalSeconds: input.intervalSeconds,
            }).pipe(Effect.provide(FetchHttpClient.layer));
          }
          if (!healthy && input.autoRollback && rollbackWorkers.length > 0) {
            printError("Post-deploy verification failed — triggering automatic Worker rollback...");
            yield* applyWorkerRollbacks(
              snapshot,
              rollbackWorkers,
              `Auto-rollback ${input.target.name}/${input.stage} after failed verification (${commitSha.slice(0, 10)})`,
            );
            if (baseReceipt) {
              yield* (yield* receiptsFor(snapshot)).save({ ...baseReceipt, rolledBack: true });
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
  });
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
        stateAccess: input.dryRun ? "read-only" : "read-write",
        updateStateStore: false,
      });
      const receipts = yield* receiptsFor(snapshot);
      const receipt = (yield* receipts.load) ?? loadLegacyReceipt(input.target.name, input.stage);
      const rollbackWorkers = changedWorkers(receipt.workers);
      if (
        receipt.target !== input.target.name ||
        receipt.stage !== input.stage ||
        receipt.stackName !== snapshot.stack.name ||
        receipt.rolledBack ||
        !rollbackWorkers.length
      ) {
        throw new Error(`No applicable rollback receipt for ${input.target.name}/${input.stage}`);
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

      const checks = input.skipSmoke
        ? []
        : buildSmokeChecks({
            target: input.target.name,
            stage: input.stage,
            outputs: yield* receipts.outputs,
          });
      if (
        !input.skipSmoke &&
        (input.target.name === "policy" || input.target.name === "relay") &&
        checks.length === 0
      ) {
        throw new Error("Cannot verify rollback without a deployed service URL.");
      }
      yield* applyWorkerRollbacks(
        snapshot,
        rollbackWorkers,
        `Rollback ${input.target.name}/${input.stage} from ${receipt.commitSha.slice(0, 10)}`,
      );

      yield* receipts.save({ ...receipt, rolledBack: true });
      yield* runSmokeChecks(checks).pipe(Effect.provide(FetchHttpClient.layer));
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
});

const run = Effect.gen(function* () {
  const args = parseArgs(process.argv.slice(2));
  // One stage per CLI process. Alchemy ranks the shell above each stack's shared dev secrets.
  if (isEphemeralPreviewStage(args.stage))
    Object.assign(process.env, previewEnvironment(args.stage));

  if (args.mode === "deploy" && args.stage === "prod" && !args.dryRun && !args.skipGitCheck) {
    verifyProdGitState();
  }

  if (args.mode === "drift") {
    yield* scanTargetDrift({ target: args.target!, stage: args.stage });
    return;
  }

  if (args.mode === "watch") {
    const target = args.target!;
    const stage = args.stage;
    const urlOverride = args.urlOverride;
    const defaults = buildSmokeChecks({
      target: target.name,
      stage,
      outputs: undefined,
      urlOverride,
    });
    const checks =
      defaults.length || (target.name !== "policy" && target.name !== "relay")
        ? defaults
        : yield* withWorkingDir(
            NodePath.join(REPO_ROOT, target.packageDir),
            Effect.gen(function* () {
              const state = yield* Alchemist.State.store({
                type: "configured",
                stage,
                entrypoint: NodePath.join(REPO_ROOT, target.entrypoint),
              });
              const outputs = yield* state.getOutput({ stack: target.stackName, stage });
              return buildSmokeChecks({ target: target.name, stage, outputs });
            }).pipe(Effect.provide([Alchemist.layer(), ReadOnlyStateAccess]), Effect.scoped),
          );
    yield* runPostDeployWatch({
      checks,
      durationSeconds: args.watchSeconds,
      intervalSeconds: args.intervalSeconds,
    }).pipe(Effect.provide(FetchHttpClient.layer));
    return;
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
        detectDrift: args.detectDrift,
        skipSmoke: args.skipSmoke,
        skipBuild: args.skipBuild,
        autoRollback: args.autoRollback,
        watchSeconds: args.watchSeconds,
        intervalSeconds: args.intervalSeconds,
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
    detectDrift: args.detectDrift,
    skipSmoke: args.skipSmoke,
    skipBuild: args.skipBuild,
    autoRollback: args.autoRollback,
    watchSeconds: args.watchSeconds,
    intervalSeconds: args.intervalSeconds,
    allow: args.allow,
  });
});

await Effect.runPromise(run);
