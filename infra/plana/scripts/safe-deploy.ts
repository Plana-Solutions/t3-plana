#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone operational deploy driver.
// Unified Alchemy deploy driver for Plana stacks (policy, sandbox-wake, bedrock, ai-spend,
// executor, relay): enforces clean-main on prod, blocks unapproved destructive plans, records
// Worker version receipts in shared Alchemy state, verifies convergence, runs bounded smoke/watch
// checks, supports verified rollback + live Worker drift checks, and manages pr-<n> previews.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as CloudflareWorkers from "@distilled.cloud/cloudflare/workers";
import * as Alchemist from "alchemy/Alchemist";
import { ReadOnlyStateAccess, State } from "alchemy/State";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  allocationsEqual,
  assertProdGitState,
  buildSmokeChecks,
  changedWorkers,
  decodeApplyReceipt,
  encodeApplyReceipt,
  evaluateWatchCycles,
  extractPlannedWorkers,
  inspectWorkerDeployment,
  isEphemeralPreviewStage,
  parseDriverArgs,
  planWorkerRollbacks,
  PREVIEW_DEPLOY_ORDER,
  PREVIEW_DESTROY_ORDER,
  previewEnvironment,
  resolveStackTarget,
  rollbackStore,
  verifySmokeBody,
  type ActiveWorkerDeployment,
  type ApplyReceipt,
  type ParsedDriverArgs,
  type PlannedWorkerRef,
  type PlannedWorkerRollback,
  type SmokeCheckSpec,
  type StackTargetName,
  type StackTargetSpec,
  type WatchObservation,
  type WorkerSnapshot,
} from "../src/deployDriver.ts";
import { classifyPlan, formatPlanViolations } from "../src/planPolicy.ts";
import { sweepPreviewSandboxes } from "../src/previewSandboxSweep.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const CALLER_CWD = process.env.INIT_CWD || process.cwd();
const RECEIPTS_ROOT = NodePath.join(REPO_ROOT, "infra/plana/.alchemy/receipts");
const HTTP_PROBE_TIMEOUT = "5 seconds";

class SafeDeployError extends Schema.TaggedError<
  SafeDeployError,
  { readonly brand: unique symbol }
>()("SafeDeployError", { message: Schema.String }) {}

const USAGE = [
  "Usage:",
  "  safe-deploy.ts <target|entrypoint> --stage <stage> [--dry-run] [--force] [--detect-drift] [--watch <sec>] [--interval <sec>] [--url <https://...>] [--allow <kind:target>] [--skip-git-check] [--skip-smoke] [--skip-build] [--no-auto-rollback]",
  "  safe-deploy.ts drift <target> --stage <stage>",
  "  safe-deploy.ts watch <target> --stage <stage> [--duration <sec>] [--interval <sec>] [--url <https://...>]",
  "  safe-deploy.ts rollback <target> --stage <stage> [--receipt <path>] [--dry-run] [--force] [--skip-smoke] [--url <https://...>]",
  "  safe-deploy.ts preview --stage <pr-N> [--dry-run] [--force] [--detect-drift] [--watch <sec>] [--allow <kind:target>] [--skip-smoke] [--skip-build]",
  "  safe-deploy.ts preview-destroy --stage <pr-N> [--dry-run]",
  "Targets: policy | sandbox-wake | bedrock | ai-spend | executor | relay",
].join("\n");

const printLine = (message: string) => {
  console.log(message);
};

const printError = (message: string) => {
  console.error(message);
};

const runGit = (gitArgs: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", gitArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();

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

const saveLocalReceipt = (receipt: ApplyReceipt) => {
  const filePath = receiptPathFor(receipt.target, receipt.stage);
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, `${encodeApplyReceipt(receipt)}\n`);
};

const loadLegacyReceipt = (
  targetName: StackTargetName,
  stage: string,
  overridePath?: string,
): ApplyReceipt => {
  const filePath = overridePath
    ? NodePath.resolve(process.cwd(), overridePath)
    : receiptPathFor(targetName, stage);
  if (!NodeFS.existsSync(filePath)) {
    throw new Error(
      `No apply receipt found in shared Alchemy state or at ${NodePath.relative(REPO_ROOT, filePath)}. Deploy '${targetName}' (${stage}) via safe-deploy first.`,
    );
  }
  return decodeApplyReceipt(NodeFS.readFileSync(filePath, "utf8"));
};

const receiptsFor = (
  context: Context.Context<State>,
  stack: { readonly name: string; readonly stage: string },
) =>
  Effect.flatten(State).pipe(
    Effect.provide(context),
    Effect.map((state) => rollbackStore(state, { name: stack.name, stage: stack.stage })),
  );

const printSummary = (snapshot: Alchemist.StackPlan, stage: string) => {
  const { summary } = snapshot;
  const parts: Array<string> = [];
  if (summary.create > 0) parts.push(`${summary.create} to create`);
  if (summary.update > 0) parts.push(`${summary.update} to update`);
  if (summary.adopted > 0) parts.push(`${summary.adopted} to adopt`);
  if (summary.replace > 0) parts.push(`${summary.replace} to replace`);
  if (summary.delete > 0) parts.push(`${summary.delete} to delete`);
  if (summary.orphaned > 0) parts.push(`${summary.orphaned} orphaned`);
  if (summary.run > 0) parts.push(`${summary.run} action(s) to run`);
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
  for (const action of snapshot.actions) {
    printLine(`  [action:${action.fqn}] ${action.action}`);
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

type WorkerDeploymentLookup =
  | { readonly ok: true; readonly deployment: ActiveWorkerDeployment }
  | { readonly ok: false; readonly error: string };

const fetchWorkerDeployment = (
  context: unknown,
  accountId: string,
  scriptName: string,
): Effect.Effect<WorkerDeploymentLookup> =>
  CloudflareWorkers.listScriptDeployments({ accountId, scriptName, perPage: 1 }).pipe(
    Effect.map((response): WorkerDeploymentLookup => ({
      ok: true,
      deployment: inspectWorkerDeployment(response.deployments),
    })),
    Effect.provideContext(context as never),
    Effect.timeout("10 seconds"),
    Effect.catch((error) =>
      Effect.succeed<WorkerDeploymentLookup>({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
  );

const readRecordString = (record: unknown, key: string): string | undefined => {
  if (record === null || typeof record !== "object" || !(key in record)) return undefined;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const captureWorkerVersions = Effect.fn("SafeDeploy.captureWorkerVersions")(function* (
  snapshot: Alchemist.StackPlan,
) {
  const workers: Array<
    PlannedWorkerRef & {
      readonly previousVersionId: string;
      readonly previousAllocation: ActiveWorkerDeployment["allocation"];
    }
  > = [];
  for (const worker of extractPlannedWorkers(snapshot.native)) {
    const lookup = yield* fetchWorkerDeployment(
      snapshot.context,
      worker.accountId,
      worker.scriptName,
    );
    if (!lookup.ok || !lookup.deployment.primaryVersionId) {
      const detail = lookup.ok ? "empty Cloudflare deployment history" : lookup.error;
      return yield* new SafeDeployError({
        message: `No active rollback version for ${worker.scriptName}: ${detail}`,
      });
    }
    workers.push({
      ...worker,
      previousVersionId: lookup.deployment.primaryVersionId,
      previousAllocation: lookup.deployment.allocation,
    });
  }
  return workers;
});

const waitForDeployedWorkerVersion = Effect.fn("SafeDeploy.waitForWorkerVersion")(function* (
  context: unknown,
  worker: {
    readonly accountId: string;
    readonly scriptName: string;
    readonly expectedVersionId: string;
  },
) {
  const expectedAllocation = [{ versionId: worker.expectedVersionId, percentage: 100 }] as const;
  let lastObserved: ActiveWorkerDeployment | null = null;
  for (let attempt = 1; attempt <= 12; attempt++) {
    const lookup = yield* fetchWorkerDeployment(context, worker.accountId, worker.scriptName);
    if (lookup.ok) {
      lastObserved = lookup.deployment;
      if (allocationsEqual(lookup.deployment.allocation, expectedAllocation)) {
        return { matched: true as const, observed: lookup.deployment };
      }
    }
    if (attempt < 12) yield* Effect.sleep("2 seconds");
  }
  return { matched: false as const, observed: lastObserved };
});

const applyWorkerRollbacks = Effect.fn("SafeDeploy.applyWorkerRollbacks")(function* (input: {
  readonly context: Context.Context<State>;
  readonly stack: { readonly name: string; readonly stage: string };
  readonly fqnByLogicalId: ReadonlyMap<string, string>;
  readonly workers: ReadonlyArray<PlannedWorkerRollback>;
  readonly reason: string;
  readonly force: boolean;
}) {
  const receipts = yield* receiptsFor(input.context, input.stack);
  for (const worker of input.workers) {
    const fqn = input.fqnByLogicalId.get(worker.logicalId);
    if (!fqn) {
      return yield* new SafeDeployError({
        message: `Cannot locate Alchemy state FQN for Worker '${worker.logicalId}' (${worker.scriptName}).`,
      });
    }
    // Invalidate Alchemy's Worker hash & versionId before shifting Cloudflare traffic so even
    // an interrupted rollback forces the next deploy to reconcile desired code cleanly.
    yield* receipts.invalidate(fqn, worker.snapshot);
    const targetSummary = worker.targetVersions
      .map((entry) => `${entry.versionId}@${entry.percentage}%`)
      .join(", ");
    printLine(`Rolling back ${worker.scriptName} (${worker.liveVersionId} -> ${targetSummary})...`);
    yield* CloudflareWorkers.createScriptDeployment({
      accountId: worker.accountId,
      scriptName: worker.scriptName,
      strategy: "percentage",
      ...(input.force ? { force: true } : {}),
      versions: [...worker.targetVersions],
      annotations: { workersMessage: input.reason },
    }).pipe(Effect.provideContext(input.context as never));

    // Confirm Cloudflare accepted and activated the exact target rollback allocation.
    const verified = yield* fetchWorkerDeployment(
      input.context,
      worker.accountId,
      worker.scriptName,
    );
    if (!verified.ok || !allocationsEqual(verified.deployment.allocation, worker.targetVersions)) {
      const observed = verified.ok
        ? verified.deployment.allocation
            .map((entry) => `${entry.versionId}@${entry.percentage}%`)
            .join(", ") || "none"
        : verified.error;
      return yield* new SafeDeployError({
        message: `Rollback verification failed for ${worker.scriptName}: expected ${targetSummary}, observed ${observed}.`,
      });
    }
    printLine(`Rolled back ${worker.scriptName} to ${targetSummary}.`);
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
          if (status < 200 || status >= 300) {
            return { route, kind: "http-error", status, detail: `HTTP ${status}` };
          }
          if (!verifySmokeBody(check.expect, body)) {
            return { route, kind: "http-error", status, detail: "unexpected response body" };
          }
          return { route, kind: "ok", status };
        }),
      ),
    ),
    Effect.timeout(HTTP_PROBE_TIMEOUT),
    Effect.catch((error) =>
      Effect.succeed({
        route: check.label,
        kind: "transport-blip" as const,
        detail: error instanceof Error ? error.message : String(error),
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
  // Observe at t=0 and at each interval up through durationSeconds so short watches wait the full window.
  const totalCycles = Math.ceil(input.durationSeconds / input.intervalSeconds) + 1;
  printLine(
    `Watching ${input.checks.length} route(s) for ${input.durationSeconds}s (${totalCycles} cycle(s), every ${input.intervalSeconds}s)...`,
  );
  const cycles: Array<ReadonlyArray<WatchObservation>> = [];
  const started = yield* Clock.currentTimeMillis;
  for (let index = 0; index < totalCycles; index++) {
    const nextCycleAt =
      index + 1 < totalCycles
        ? started + Math.min(input.durationSeconds, (index + 1) * input.intervalSeconds) * 1000
        : started + input.durationSeconds * 1000 + 5_000;
    const remaining = Math.max(1_000, nextCycleAt - (yield* Clock.currentTimeMillis));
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
    if (
      !interim.ok &&
      interim.reason !== "transport-blip-ratio" &&
      interim.reason !== "no-healthy-observation"
    ) {
      printError(`Watch failed (${interim.reason}): ${interim.detail}`);
      process.exitCode = 1;
      return false;
    }
    if (index + 1 < totalCycles) {
      const delay = nextCycleAt - (yield* Clock.currentTimeMillis);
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

interface ActiveMutationLease {
  readonly ownerId: string;
  readonly checkHeld: () => Effect.Effect<{ readonly held: boolean; readonly detail: string }>;
  readonly renew: () => Effect.Effect<{ readonly held: boolean; readonly detail: string }>;
}

const formatLostLease = (
  stackName: string,
  stage: string,
  check: {
    readonly holder: {
      readonly ownerId: string;
      readonly commitSha: string;
      readonly expiresAt: string;
    } | null;
    readonly expired: boolean;
  },
) => {
  if (check.expired && check.holder) {
    return `Mutation lease for ${stackName}/${stage} expired at ${check.holder.expiresAt}.`;
  }
  if (check.holder) {
    return `Mutation lease for ${stackName}/${stage} was taken over by owner ${check.holder.ownerId} (commit ${check.holder.commitSha.slice(0, 10)}, expires ${check.holder.expiresAt}).`;
  }
  return `Mutation lease for ${stackName}/${stage} is no longer held.`;
};

// Serializes mutating operations per stack and stage across operators and CI via shared Alchemy state.
const withMutationLease = Effect.fn("SafeDeploy.withMutationLease")(function* <A, E, R>(
  input: {
    readonly stackName: string;
    readonly stage: string;
    readonly entrypoint: string;
    readonly commitSha: string;
    readonly force: boolean;
  },
  body: (lease: ActiveMutationLease) => Effect.Effect<A, E, R>,
) {
  const state = yield* Alchemist.State.store({
    type: "configured",
    stage: input.stage,
    entrypoint: input.entrypoint,
  });
  const store = rollbackStore(state, { name: input.stackName, stage: input.stage });
  const ownerId = NodeCrypto.randomUUID();
  const acquisition = yield* store.acquireLease({
    ownerId,
    commitSha: input.commitSha,
    force: input.force,
  });
  if (!acquisition.acquired) {
    return yield* new SafeDeployError({
      message: `Another deploy or rollback holds the mutation lease for ${input.stackName}/${input.stage} (owner ${acquisition.holder.ownerId}, commit ${acquisition.holder.commitSha.slice(0, 10)}, expires ${acquisition.holder.expiresAt}). Wait for it to finish or pass --force only after confirming no other run is active.`,
    });
  }
  const lease: ActiveMutationLease = {
    ownerId,
    checkHeld: () =>
      store.assertLeaseHeld(ownerId).pipe(
        Effect.map((result) =>
          result.held
            ? { held: true, detail: "" }
            : { held: false, detail: formatLostLease(input.stackName, input.stage, result) },
        ),
        Effect.catch((error) =>
          Effect.succeed({
            held: false,
            detail: `Unable to verify mutation lease for ${input.stackName}/${input.stage}: ${error instanceof Error ? error.message : String(error)}`,
          }),
        ),
      ),
    renew: () =>
      store.renewLease(ownerId).pipe(
        Effect.map((result) =>
          result.held
            ? { held: true, detail: "" }
            : { held: false, detail: formatLostLease(input.stackName, input.stage, result) },
        ),
        Effect.catch((error) =>
          Effect.succeed({
            held: false,
            detail: `Unable to renew mutation lease for ${input.stackName}/${input.stage}: ${error instanceof Error ? error.message : String(error)}`,
          }),
        ),
      ),
  };
  return yield* body(lease).pipe(
    Effect.ensuring(
      store.releaseLease(ownerId).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            printError(
              `Warning: could not release mutation lease for ${input.stackName}/${input.stage}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }),
        ),
      ),
    ),
  );
});

// Supplement Alchemy's native Drift.scan with live Cloudflare Worker deployment comparison so a
// code-only Worker rollback (where the previous version still exists) is always flagged as drift.
const checkLiveWorkerVersionDrift = Effect.fn("SafeDeploy.workerVersionDrift")(function* (
  scan: Alchemist.Drift.DriftScan,
) {
  const mismatches: Array<string> = [];
  for (const resource of scan.resources) {
    if (resource.resourceType !== "Cloudflare.Worker") continue;
    const accountId = readRecordString(resource.actual, "accountId");
    const scriptName =
      readRecordString(resource.actual, "workerName") ??
      readRecordString(resource.actual, "scriptName");
    const recordedVersionId = readRecordString(resource.actual, "versionId");
    if (!accountId || !scriptName || !recordedVersionId) continue;

    const live = yield* fetchWorkerDeployment(scan.context, accountId, scriptName);
    if (!live.ok) {
      mismatches.push(
        `[${resource.logicalId}] unable to read live deployment for '${scriptName}': ${live.error}`,
      );
      continue;
    }
    const expectedAllocation = [{ versionId: recordedVersionId, percentage: 100 }] as const;
    if (!allocationsEqual(live.deployment.allocation, expectedAllocation)) {
      const liveDesc =
        live.deployment.allocation
          .map((entry) => `${entry.versionId}@${entry.percentage}%`)
          .join(", ") || "none";
      mismatches.push(
        `[${resource.logicalId}] live Cloudflare deployment (${liveDesc}) differs from Alchemy state (${recordedVersionId}@100%) — likely rolled back or split; reconcile before deploying`,
      );
    }
  }
  return mismatches;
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
      const workerMismatches = yield* checkLiveWorkerVersionDrift(scan);
      for (const mismatch of workerMismatches) {
        printError(`  ${mismatch}`);
      }
      const drifted = Alchemist.Drift.hasDrift(scan) || workerMismatches.length > 0;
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

const deploySingleStack = (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly detectDrift: boolean;
  readonly skipSmoke: boolean;
  readonly skipBuild: boolean;
  readonly autoRollback: boolean;
  readonly watchSeconds: number;
  readonly intervalSeconds: number;
  readonly urlOverride: string | undefined;
  readonly allow: ReadonlyArray<string>;
  readonly previewDryRun?: boolean;
}) => {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);
  const mergedAllow = [...input.target.defaultAllow, ...input.allow];

  // Pack sandbox tarball even on dry-run (build stamp makes up-to-date runs near-instant)
  // so Alchemy plans against the exact Docker build context that apply will ship.
  if (!input.skipBuild && input.target.name === "sandbox-wake") {
    packSandboxTarballIfNeeded(input.force);
  }

  return Effect.gen(function* () {
    if (input.detectDrift) {
      const clean = yield* scanTargetDrift({ target: input.target, stage: input.stage });
      if (!clean) return false;
    }

    return yield* withWorkingDir(
      workingDir,
      Effect.gen(function* () {
        const commitSha = readGitHeadSha();
        const runDeploy = Effect.fnUntraced(function* (lease: ActiveMutationLease | undefined) {
          const stack = yield* Alchemist.importStack(entrypoint);
          const planEffect = Alchemist.plan({
            stack,
            stage: input.stage,
            operation: "deploy",
            force: input.force,
            stateAccess: input.dryRun ? "read-only" : "read-write",
            updateStateStore: !input.dryRun,
          });

          const snapshot = input.previewDryRun
            ? yield* planEffect.pipe(
                Effect.catchIf(
                  (error) =>
                    error !== null &&
                    typeof error === "object" &&
                    "_tag" in error &&
                    String((error as { readonly _tag?: unknown })._tag) === "InvalidReferenceError",
                  (error) => {
                    printLine(
                      `Preview dry-run: ${input.target.stackName} (${input.stage}) is blocked pending prerequisite stack's first apply (${error instanceof Error ? error.message : String(error)}).`,
                    );
                    return Effect.undefined;
                  },
                ),
              )
            : yield* planEffect;

          if (!snapshot) return true;

          printSummary(snapshot, input.stage);

          const shouldApply = printClassification(
            classifyPlan(snapshot.native, mergedAllow),
            input.dryRun,
          );
          if (!shouldApply) return process.exitCode !== 1;

          const plannedWorkers = yield* captureWorkerVersions(snapshot);
          const fqnByLogicalId = new Map(
            plannedWorkers.map((worker) => [worker.logicalId, worker.fqn]),
          );
          const startedAt = DateTime.formatIso(yield* DateTime.now);
          const store = yield* receiptsFor(snapshot.context, snapshot.stack);

          // Save in-flight receipt under a separate pending key so an interrupted or unconfirmed
          // deploy never overwrites the last confirmed rollback target.
          if (plannedWorkers.length > 0) {
            const applyingReceipt: ApplyReceipt = {
              target: input.target.name,
              stackName: snapshot.stack.name,
              stage: input.stage,
              commitSha,
              appliedAt: startedAt,
              status: "applying",
              workers: plannedWorkers.map((worker) => ({
                logicalId: worker.logicalId,
                scriptName: worker.scriptName,
                accountId: worker.accountId,
                action: worker.action,
                previousVersionId: worker.previousVersionId,
                ...(worker.previousAllocation.length > 0
                  ? { previousAllocation: [...worker.previousAllocation] }
                  : {}),
                deployedVersionId: null,
              })),
            };
            yield* store.savePending(applyingReceipt);
          }

          const outputs = yield* Alchemist.apply(snapshot);
          printOutputs(outputs);

          // Confirm we still hold the mutation lease before attributing persisted versions or
          // touching rollback receipts (another operator could have broken the lease with --force).
          if (lease) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              printError(
                `${leaseCheck.detail} Preserving rollback receipts and refusing automatic rollback.`,
              );
              process.exitCode = 1;
              return false;
            }
          }

          // Read the authoritative Worker versionId Alchemy persisted during apply and confirm live
          // Cloudflare traffic converged to THAT exact version (so a concurrent deploy C is never
          // mistaken for our deploy B).
          const snapshots: Array<WorkerSnapshot> = [];
          let unconfirmedWorkers = false;
          for (const worker of plannedWorkers) {
            const persistedVersionId = yield* store.readWorkerVersionId(worker.fqn, worker);
            if (!persistedVersionId) {
              printError(
                `Worker deployment verification incomplete for '${worker.scriptName}': Alchemy state recorded no versionId after apply.`,
              );
              unconfirmedWorkers = true;
              snapshots.push({
                logicalId: worker.logicalId,
                scriptName: worker.scriptName,
                accountId: worker.accountId,
                action: worker.action,
                previousVersionId: worker.previousVersionId,
                ...(worker.previousAllocation.length > 0
                  ? { previousAllocation: [...worker.previousAllocation] }
                  : {}),
                deployedVersionId: null,
              });
              continue;
            }
            if (persistedVersionId === worker.previousVersionId) {
              // Verify live Cloudflare traffic still matches the recorded previous allocation
              // before treating this Worker as unchanged and clearing the pending receipt.
              const prevAlloc =
                worker.previousAllocation.length > 0
                  ? worker.previousAllocation
                  : [{ versionId: worker.previousVersionId, percentage: 100 }];
              const live = yield* fetchWorkerDeployment(
                snapshot.context,
                worker.accountId,
                worker.scriptName,
              );
              if (!live.ok || !allocationsEqual(live.deployment.allocation, prevAlloc)) {
                const observedDesc = live.ok
                  ? live.deployment.allocation
                      .map((entry) => `${entry.versionId}@${entry.percentage}%`)
                      .join(", ") || "none"
                  : live.error;
                printError(
                  `Worker deployment verification failed for '${worker.scriptName}': Alchemy kept ${persistedVersionId}, but live Cloudflare deployment is ${observedDesc}. Preserving prior confirmed receipt.`,
                );
                unconfirmedWorkers = true;
                snapshots.push({
                  logicalId: worker.logicalId,
                  scriptName: worker.scriptName,
                  accountId: worker.accountId,
                  action: worker.action,
                  previousVersionId: worker.previousVersionId,
                  ...(worker.previousAllocation.length > 0
                    ? { previousAllocation: [...worker.previousAllocation] }
                    : {}),
                  deployedVersionId: null,
                });
                continue;
              }
              snapshots.push({
                logicalId: worker.logicalId,
                scriptName: worker.scriptName,
                accountId: worker.accountId,
                action: worker.action,
                previousVersionId: worker.previousVersionId,
                ...(worker.previousAllocation.length > 0
                  ? { previousAllocation: [...worker.previousAllocation] }
                  : {}),
                deployedVersionId: persistedVersionId,
              });
              continue;
            }
            const verification = yield* waitForDeployedWorkerVersion(snapshot.context, {
              accountId: worker.accountId,
              scriptName: worker.scriptName,
              expectedVersionId: persistedVersionId,
            }).pipe(
              Effect.timeoutOrElse({
                duration: "24 seconds",
                orElse: () => Effect.succeed({ matched: false as const, observed: null }),
              }),
            );
            if (!verification.matched) {
              const observedDesc = verification.observed
                ? verification.observed.allocation
                    .map((entry) => `${entry.versionId}@${entry.percentage}%`)
                    .join(", ") || "none"
                : "unavailable";
              printError(
                `Worker deployment verification failed for '${worker.scriptName}': Alchemy deployed ${persistedVersionId}@100%, but Cloudflare reports ${observedDesc}. Preserving prior confirmed receipt and refusing automatic rollback.`,
              );
              unconfirmedWorkers = true;
              snapshots.push({
                logicalId: worker.logicalId,
                scriptName: worker.scriptName,
                accountId: worker.accountId,
                action: worker.action,
                previousVersionId: worker.previousVersionId,
                ...(worker.previousAllocation.length > 0
                  ? { previousAllocation: [...worker.previousAllocation] }
                  : {}),
                deployedVersionId: null,
              });
              continue;
            }
            snapshots.push({
              logicalId: worker.logicalId,
              scriptName: worker.scriptName,
              accountId: worker.accountId,
              action: worker.action,
              previousVersionId: worker.previousVersionId,
              ...(worker.previousAllocation.length > 0
                ? { previousAllocation: [...worker.previousAllocation] }
                : {}),
              deployedVersionId: persistedVersionId,
            });
          }

          const completedAt = DateTime.formatIso(yield* DateTime.now);
          const appliedWorkers = changedWorkers(snapshots);
          const appliedReceipt: ApplyReceipt | undefined =
            !unconfirmedWorkers && appliedWorkers.length > 0
              ? {
                  target: input.target.name,
                  stackName: snapshot.stack.name,
                  stage: input.stage,
                  commitSha,
                  appliedAt: completedAt,
                  status: "applied",
                  workers: appliedWorkers,
                }
              : undefined;

          if (lease && (appliedReceipt || (!unconfirmedWorkers && plannedWorkers.length > 0))) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              printError(
                `${leaseCheck.detail} Preserving rollback receipts and refusing automatic rollback.`,
              );
              process.exitCode = 1;
              return false;
            }
          }

          if (appliedReceipt) {
            yield* store.save(appliedReceipt);
            yield* store.clearPending();
            saveLocalReceipt(appliedReceipt);
          } else if (!unconfirmedWorkers && plannedWorkers.length > 0) {
            yield* store.clearPending();
          }

          if (unconfirmedWorkers) {
            process.exitCode = 1;
            return false;
          }

          if (!input.skipSmoke) {
            if (lease) {
              const renewed = yield* lease.renew();
              if (!renewed.held) {
                printError(`${renewed.detail} Skipping automatic rollback.`);
                process.exitCode = 1;
                return false;
              }
            }
            const checks = buildSmokeChecks({
              target: input.target.name,
              stage: input.stage,
              outputs,
              urlOverride: input.urlOverride,
            });
            const eligibleAutoRollback = input.target.autoRollbackWorkerIds;
            const hasEligibleRollbackWorkers =
              appliedReceipt !== undefined &&
              appliedReceipt.workers.some((worker) =>
                eligibleAutoRollback.includes(worker.logicalId),
              );
            const rollbackHint = hasEligibleRollbackWorkers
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
            if (!healthy && input.autoRollback && appliedReceipt && hasEligibleRollbackWorkers) {
              if (lease) {
                const leaseCheck = yield* lease.checkHeld();
                if (!leaseCheck.held) {
                  printError(`Automatic rollback skipped: ${leaseCheck.detail}`);
                  process.exitCode = 1;
                  return false;
                }
              }
              const liveDeployments = new Map<string, ActiveWorkerDeployment | null>();
              for (const entry of appliedReceipt.workers) {
                const live = yield* fetchWorkerDeployment(
                  snapshot.context,
                  entry.accountId,
                  entry.scriptName,
                );
                liveDeployments.set(entry.logicalId, live.ok ? live.deployment : null);
              }
              const rollbackPlan = planWorkerRollbacks({
                receipt: appliedReceipt,
                expectedTarget: input.target.name,
                expectedStackName: snapshot.stack.name,
                expectedStage: input.stage,
                liveDeploymentsByLogicalId: liveDeployments,
                automatic: true,
                force: false,
                allowedLogicalIds: eligibleAutoRollback,
              });
              if (!rollbackPlan.ok) {
                printError(`Automatic rollback skipped: ${rollbackPlan.reason}`);
                process.exitCode = 1;
                return false;
              }
              printError(
                "Post-deploy verification failed — triggering automatic Worker rollback...",
              );
              yield* applyWorkerRollbacks({
                context: snapshot.context,
                stack: snapshot.stack,
                fqnByLogicalId,
                workers: rollbackPlan.workers,
                reason: `Auto-rollback ${input.target.name}/${input.stage} after failed verification (${commitSha.slice(0, 10)})`,
                // Never force automatic rollbacks: Cloudflare must block if secrets changed.
                force: false,
              });
              const rolledBackReceipt: ApplyReceipt = {
                ...appliedReceipt,
                status: "rolled-back",
                rolledBack: true,
              };
              yield* store.save(rolledBackReceipt);
              saveLocalReceipt(rolledBackReceipt);
              yield* runSmokeChecks(checks).pipe(Effect.provide(FetchHttpClient.layer));
              process.exitCode = 1;
              return false;
            }
            return healthy;
          }

          return true;
        });

        if (input.dryRun) {
          return yield* runDeploy(undefined);
        }
        return yield* withMutationLease(
          {
            stackName: input.target.stackName,
            stage: input.stage,
            entrypoint,
            commitSha,
            force: input.force,
          },
          (lease) => runDeploy(lease),
        );
      }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
    );
  });
};

const destroyPreviewStack = (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
}) => {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);

  return withWorkingDir(
    workingDir,
    Effect.gen(function* () {
      const execute = Effect.gen(function* () {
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
        // Compatibility cleanup for older preview stages deployed before PreviewSandboxSweep existed.
        if (input.target.name === "sandbox-wake") {
          const hasSweepResource = Object.values(snapshot.native.deletions).some(
            (node) => node?.resource.Type === "PlanaSandboxWake.PreviewSandboxSweep",
          );
          if (!hasSweepResource) {
            const apiKey = yield* Config.option(
              Config.schema(
                Schema.RedactedFromValue(Schema.NonEmptyString),
                "DAYTONA_SANDBOX_WAKE_API_KEY",
              ),
            ).pipe(Effect.provideContext(snapshot.context as never));
            if (Option.isNone(apiKey)) {
              return yield* new SafeDeployError({
                message: `DAYTONA_SANDBOX_WAKE_API_KEY is required to sweep preview Daytona sandboxes for ${input.stage}.`,
              });
            }
            printLine(
              `Running compatibility Daytona preview sweep for ${input.stage} (no PreviewSandboxSweep resource in state)...`,
            );
            yield* sweepPreviewSandboxes({
              stage: input.stage,
              apiKey: apiKey.value,
            }).pipe(Effect.provide(FetchHttpClient.layer));
          }
        }
        if (!Alchemist.hasChanges(snapshot)) return;
        yield* Alchemist.apply(snapshot);
      });

      if (input.dryRun) {
        yield* execute;
        return;
      }
      yield* withMutationLease(
        {
          stackName: input.target.stackName,
          stage: input.stage,
          entrypoint,
          commitSha: readGitHeadSha(),
          force: input.force,
        },
        () => execute,
      );
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
};

// Manual rollback uses Alchemist.Drift.scan (which calls buildWithoutProgram) so emergency
// recovery works even if the current checkout's stack program is broken or missing build files.
const rollbackTarget = Effect.fn("SafeDeploy.rollbackTarget")(function* (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
  readonly receiptPath: string | undefined;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly skipSmoke: boolean;
  readonly urlOverride: string | undefined;
}) {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);

  yield* withWorkingDir(
    workingDir,
    Effect.gen(function* () {
      const execute = Effect.fnUntraced(function* (lease: ActiveMutationLease | undefined) {
        const stack = yield* Alchemist.importStack(entrypoint);
        const scan = yield* Alchemist.Drift.scan({
          stack,
          stage: input.stage,
          stateAccess: input.dryRun ? "read-only" : "read-write",
          updateStateStore: false,
        });
        const receipts = yield* receiptsFor(scan.context, scan.stack);
        let receiptSource: "confirmed" | "pending" | "file" = "file";
        let receipt: ApplyReceipt;
        if (input.receiptPath) {
          receipt = loadLegacyReceipt(input.target.name, input.stage, input.receiptPath);
          receiptSource = "file";
        } else {
          const pending = yield* receipts.loadPending;
          const confirmed = yield* receipts.load;
          let pendingChangedLive = false;
          if (pending) {
            for (const worker of pending.workers) {
              if (!worker.previousVersionId) continue;
              const live = yield* fetchWorkerDeployment(
                scan.context,
                worker.accountId,
                worker.scriptName,
              );
              const prevAlloc =
                worker.previousAllocation && worker.previousAllocation.length > 0
                  ? worker.previousAllocation
                  : [{ versionId: worker.previousVersionId, percentage: 100 }];
              if (!live.ok || !allocationsEqual(live.deployment.allocation, prevAlloc)) {
                pendingChangedLive = true;
                break;
              }
            }
          }
          if (pending && pendingChangedLive) {
            receipt = pending;
            receiptSource = "pending";
          } else if (confirmed) {
            receipt = confirmed;
            receiptSource = "confirmed";
          } else if (pending) {
            receipt = pending;
            receiptSource = "pending";
          } else {
            receipt = loadLegacyReceipt(input.target.name, input.stage);
            receiptSource = "file";
          }
        }

        const fqnByLogicalId = new Map<string, string>();
        for (const resource of scan.resources) {
          if (resource.resourceType === "Cloudflare.Worker") {
            fqnByLogicalId.set(resource.logicalId, resource.fqn);
          }
        }

        // Current Alchemy state may belong to a later apply. Only the receipt can establish ownership.
        const liveDeployments = new Map<string, ActiveWorkerDeployment | null>();
        for (const worker of receipt.workers) {
          const lookup = yield* fetchWorkerDeployment(
            scan.context,
            worker.accountId,
            worker.scriptName,
          );
          liveDeployments.set(worker.logicalId, lookup.ok ? lookup.deployment : null);
        }

        const rollbackPlan = planWorkerRollbacks({
          receipt,
          expectedTarget: input.target.name,
          expectedStackName: scan.stack.name,
          expectedStage: input.stage,
          liveDeploymentsByLogicalId: liveDeployments,
          automatic: false,
          force: input.force,
        });
        if (!rollbackPlan.ok) {
          return yield* new SafeDeployError({ message: rollbackPlan.reason });
        }

        if (input.dryRun) {
          printLine(
            `Dry-run rollback for ${input.target.name}/${input.stage} (${receiptSource} receipt from ${receipt.appliedAt}, commit ${receipt.commitSha.slice(0, 10)}):`,
          );
          for (const worker of rollbackPlan.workers) {
            const targetSummary = worker.targetVersions
              .map((entry) => `${entry.versionId}@${entry.percentage}%`)
              .join(", ");
            printLine(`  - ${worker.scriptName}: ${worker.liveVersionId} -> ${targetSummary}`);
          }
          return;
        }

        const checks = input.skipSmoke
          ? []
          : buildSmokeChecks({
              target: input.target.name,
              stage: input.stage,
              outputs: yield* receipts.outputs,
              urlOverride: input.urlOverride,
            });
        if (
          !input.skipSmoke &&
          (input.target.name === "policy" || input.target.name === "relay") &&
          checks.length === 0
        ) {
          return yield* new SafeDeployError({
            message: "Cannot verify rollback without a deployed service URL.",
          });
        }

        if (lease) {
          const leaseCheck = yield* lease.checkHeld();
          if (!leaseCheck.held) {
            return yield* new SafeDeployError({ message: leaseCheck.detail });
          }
        }

        yield* applyWorkerRollbacks({
          context: scan.context,
          stack: scan.stack,
          fqnByLogicalId,
          workers: rollbackPlan.workers,
          reason: `Rollback ${input.target.name}/${input.stage} from ${receipt.commitSha.slice(0, 10)}`,
          force: input.force,
        });

        const rolledBackReceipt: ApplyReceipt = {
          ...receipt,
          status: "rolled-back",
          rolledBack: true,
        };
        // Never let an explicit `--receipt <older file>` overwrite shared state's latest receipt.
        if (receiptSource === "confirmed") {
          yield* receipts.save(rolledBackReceipt);
          yield* receipts.clearPending();
          saveLocalReceipt(rolledBackReceipt);
        } else if (receiptSource === "pending") {
          yield* receipts.clearPending();
          saveLocalReceipt(rolledBackReceipt);
        }
        if (checks.length > 0) {
          yield* runSmokeChecks(checks).pipe(Effect.provide(FetchHttpClient.layer));
        }
      });

      if (input.dryRun) {
        yield* execute(undefined);
        return;
      }
      yield* withMutationLease(
        {
          stackName: input.target.stackName,
          stage: input.stage,
          entrypoint,
          commitSha: readGitHeadSha(),
          force: input.force,
        },
        (lease) => execute(lease),
      );
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
});

const run = Effect.gen(function* () {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    printLine(USAGE);
    return;
  }
  const args: ParsedDriverArgs = parseDriverArgs(rawArgs, REPO_ROOT);
  // One stage per CLI process. Alchemy ranks the shell above each stack's shared dev secrets.
  if (isEphemeralPreviewStage(args.stage)) {
    Object.assign(process.env, previewEnvironment(args.stage));
  }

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
    // Resolve explicit --url first, then deployed stack outputs from shared state, then fallback.
    let outputs: unknown = undefined;
    if (
      !args.urlOverride &&
      (target.name === "policy" || target.name === "relay" || target.name === "executor")
    ) {
      outputs = yield* withWorkingDir(
        NodePath.join(REPO_ROOT, target.packageDir),
        Effect.gen(function* () {
          const state = yield* Alchemist.State.store({
            type: "configured",
            stage,
            entrypoint: NodePath.join(REPO_ROOT, target.entrypoint),
          });
          return yield* state.getOutput({ stack: target.stackName, stage });
        }).pipe(
          Effect.provide([Alchemist.layer(), ReadOnlyStateAccess]),
          Effect.scoped,
          Effect.orElseSucceed(() => undefined),
        ),
      );
    }
    const checks = buildSmokeChecks({
      target: target.name,
      stage,
      outputs,
      urlOverride: args.urlOverride,
    });
    yield* runPostDeployWatch({
      checks,
      durationSeconds: args.watchSeconds,
      intervalSeconds: args.intervalSeconds,
    }).pipe(Effect.provide(FetchHttpClient.layer));
    return;
  }

  if (args.mode === "rollback") {
    const resolvedReceiptPath = args.receiptPath
      ? NodePath.resolve(CALLER_CWD, args.receiptPath)
      : undefined;
    yield* rollbackTarget({
      target: args.target!,
      stage: args.stage,
      receiptPath: resolvedReceiptPath,
      dryRun: args.dryRun,
      force: args.force,
      skipSmoke: args.skipSmoke,
      urlOverride: args.urlOverride,
    });
    return;
  }

  if (args.mode === "preview") {
    for (const targetName of PREVIEW_DEPLOY_ORDER) {
      const target = resolveStackTarget(targetName)!;
      printLine(`\n=== Preview deploy: ${target.name} (${args.stage}) ===`);
      const ok = yield* deploySingleStack({
        target,
        stage: args.stage,
        dryRun: args.dryRun,
        force: args.force,
        detectDrift: args.detectDrift,
        skipSmoke: args.skipSmoke,
        skipBuild: args.skipBuild,
        autoRollback: args.autoRollback,
        watchSeconds: args.watchSeconds,
        intervalSeconds: args.intervalSeconds,
        urlOverride: undefined,
        allow: args.allow,
        previewDryRun: args.dryRun,
      });
      if (!ok) return;
    }
    return;
  }

  if (args.mode === "preview-destroy") {
    for (const targetName of PREVIEW_DESTROY_ORDER) {
      const target = resolveStackTarget(targetName)!;
      printLine(`\n=== Preview destroy: ${target.name} (${args.stage}) ===`);
      yield* destroyPreviewStack({
        target,
        stage: args.stage,
        dryRun: args.dryRun,
        force: args.force,
      });
    }
    return;
  }

  yield* deploySingleStack({
    target: args.target!,
    stage: args.stage,
    dryRun: args.dryRun,
    force: args.force,
    detectDrift: args.detectDrift,
    skipSmoke: args.skipSmoke,
    skipBuild: args.skipBuild,
    autoRollback: args.autoRollback,
    watchSeconds: args.watchSeconds,
    intervalSeconds: args.intervalSeconds,
    urlOverride: args.urlOverride,
    allow: args.allow,
  });
});

Effect.runPromise(run).catch((error: unknown) => {
  printError(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
