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
import * as CloudflareEnvironment from "@alchemy.run/cloudflare/CloudflareEnvironment";
import * as CloudflareWorkers from "@distilled.cloud/cloudflare/workers";
import * as Alchemist from "alchemy/Alchemist";
import { buildWithoutProgram } from "alchemy/Alchemist/Operations";
import { createPhysicalName } from "alchemy/PhysicalName";
import { ResourceContext } from "alchemy/ResourceContext";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { ReadOnlyStateAccess, State } from "alchemy/State";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  allocationsEqual,
  assertProdGitState,
  buildSmokeChecks,
  changedWorkers,
  classifyPendingBeforeDeploy,
  decodeApplyReceipt,
  encodeApplyReceipt,
  evaluateWatchCycles,
  extractPlannedWorkers,
  extractReplacedWorkerFromNode,
  extractReplacedWorkers,
  inspectWorkerDeployment,
  isCleanupOnlyWorkerReplace,
  isEphemeralPreviewStage,
  isPendingAlreadyPromoted,
  parseDriverArgs,
  planWorkerRollbacks,
  PREVIEW_DEPLOY_ORDER,
  PREVIEW_DESTROY_ORDER,
  previewEnvironment,
  pruneReplacedWorkersFromReceipt,
  resolveStackTarget,
  rollbackStore,
  selectRollbackReceipt,
  sendRollbackDeploymentOnce,
  verifySmokeBody,
  verifyWorkerApplyProvenance,
  type ActiveWorkerDeployment,
  type ApplyReceipt,
  type ParsedDriverArgs,
  type PlannedWorkerRef,
  type PlannedWorkerRollback,
  type ReplacedWorkerRef,
  type ReplacementAnchor,
  type ReplacementIntent,
  type SmokeCheckSpec,
  type StackTargetName,
  type StackTargetSpec,
  type WatchObservation,
  type WorkerDeploymentEntry,
  type WorkerSnapshot,
} from "../src/deployDriver.ts";
import {
  MUTATION_LEASE_RENEW_INTERVAL_MS,
  mutationLockKey,
  openCloudflareLeaseStore,
  withAcquiredLease,
} from "../src/deployLease.ts";
import { classifyPlan, formatPlanViolations } from "../src/planPolicy.ts";
import { sweepPreviewSandboxes } from "../src/previewSandboxSweep.ts";
import {
  scopePreviewPolicySigningKey,
  scopeSandboxBackupKeyForStage,
} from "../src/sandboxBackup.ts";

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
  "  safe-deploy.ts <target|entrypoint> --stage <stage> [--dry-run] [--force] [--break-lease] [--detect-drift] [--watch <sec>] [--interval <sec>] [--url <https://...>] [--allow <kind:target>] [--forbid-write <Type>] [--skip-git-check] [--skip-smoke] [--skip-build] [--no-auto-rollback]",
  "  safe-deploy.ts drift <target> --stage <stage>",
  "  safe-deploy.ts watch <target> --stage <stage> [--duration <sec>] [--interval <sec>] [--url <https://...>]",
  "  safe-deploy.ts rollback <target> --stage <stage> [--receipt <path>] [--dry-run] [--force] [--break-lease] [--skip-smoke] [--url <https://...>]",
  "  safe-deploy.ts preview --stage <pr-N> [--dry-run] [--force] [--break-lease] [--detect-drift] [--watch <sec>] [--allow <kind:target>] [--forbid-write <Type>] [--skip-smoke] [--skip-build]",
  "  safe-deploy.ts preview-destroy --stage <pr-N> [--dry-run] [--break-lease]",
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

const verifyProdGitState = (expectedHeadSha?: string): string => {
  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const headSha = runGit(["rev-parse", "HEAD"]);
  if (expectedHeadSha && headSha !== expectedHeadSha) {
    throw new Error(
      `HEAD changed during prod deploy setup (validated ${expectedHeadSha.slice(0, 10)}, now ${headSha.slice(0, 10)}). Re-run from a stable clean main checkout.`,
    );
  }
  const originMainSha = runGit(["ls-remote", "--exit-code", "origin", "refs/heads/main"]).split(
    /\s+/,
  )[0]!;
  const dirty = runGit(["status", "--porcelain"]).length > 0;
  assertProdGitState({ branch, headSha, originMainSha, dirty });
  return headSha;
};

const receiptPathFor = (targetName: string, stage: string): string =>
  NodePath.join(RECEIPTS_ROOT, targetName, `${stage}.json`);

const saveLocalReceipt = (receipt: ApplyReceipt) => {
  const filePath = receiptPathFor(receipt.target, receipt.stage);
  try {
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
    NodeFS.writeFileSync(filePath, `${encodeApplyReceipt(receipt)}\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    printError(
      `Warning: failed to write local receipt ${NodePath.relative(REPO_ROOT, filePath)} (${detail}); continuing because shared Alchemy state is authoritative.`,
    );
  }
};

const removeLocalFileBestEffort = (filePath: string, label: string, suffix = "") => {
  try {
    if (NodeFS.existsSync(filePath)) {
      NodeFS.rmSync(filePath, { force: true });
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    printError(
      `Warning: failed to remove ${label} ${NodePath.relative(REPO_ROOT, filePath)} (${detail})${suffix}.`,
    );
  }
};

const removeLocalReceipt = (targetName: string, stage: string) =>
  removeLocalFileBestEffort(
    receiptPathFor(targetName, stage),
    "local receipt",
    "; continuing because shared Alchemy state is authoritative",
  );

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
  | {
      readonly ok: true;
      readonly deployment: ActiveWorkerDeployment;
      readonly deployments: ReadonlyArray<WorkerDeploymentEntry>;
    }
  | { readonly ok: false; readonly notFound: boolean; readonly error: string };

const fetchWorkerDeployment = Effect.fn("SafeDeploy.fetchWorkerDeployment")(
  function* (context: unknown, accountId: string, scriptName: string, perPage = 1) {
    let lastStatus: number | null = null;
    const clientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    const baseCall = CloudflareWorkers.listScriptDeployments({ accountId, scriptName, perPage });
    const call = Option.isSome(clientOption)
      ? baseCall.pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.tap(clientOption.value, (response) =>
              Effect.sync(() => {
                lastStatus = response.status;
              }),
            ),
          ),
        )
      : baseCall;
    return yield* call.pipe(
      Effect.map((response): WorkerDeploymentLookup => ({
        ok: true,
        deployment: inspectWorkerDeployment(response.deployments),
        deployments: response.deployments,
      })),
      Effect.timeout("10 seconds"),
      Effect.catch((error) =>
        Effect.succeed<WorkerDeploymentLookup>({
          ok: false,
          notFound:
            lastStatus === 404 &&
            typeof error === "object" &&
            error !== null &&
            "_tag" in error &&
            (error as { readonly _tag?: unknown })._tag === "WorkerNotFound",
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
  },
  (effect, context) => effect.pipe(Effect.provideContext(context as never)),
);

const readRecordString = (record: unknown, key: string): string | undefined => {
  if (record === null || typeof record !== "object" || !(key in record)) return undefined;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const captureWorkerVersions = Effect.fn("SafeDeploy.captureWorkerVersions")(function* (
  snapshot: Alchemist.StackPlan,
  excludeFqns?: ReadonlySet<string>,
) {
  const workers: Array<
    PlannedWorkerRef & {
      readonly previousDeploymentId: string;
      readonly previousVersionId: string;
      readonly previousAllocation: ActiveWorkerDeployment["allocation"];
    }
  > = [];
  for (const worker of extractPlannedWorkers(snapshot.native, excludeFqns)) {
    const lookup = yield* fetchWorkerDeployment(
      snapshot.context,
      worker.accountId,
      worker.scriptName,
      1,
    );
    const latestId = lookup.ok ? lookup.deployments[0]?.id : undefined;
    if (!lookup.ok || !lookup.deployment.primaryVersionId || !latestId) {
      const detail = lookup.ok ? "empty Cloudflare deployment history" : lookup.error;
      return yield* new SafeDeployError({
        message: `No active rollback version for ${worker.scriptName}: ${detail}`,
      });
    }
    workers.push({
      ...worker,
      previousDeploymentId: latestId,
      previousVersionId: lookup.deployment.primaryVersionId,
      previousAllocation: lookup.deployment.allocation,
    });
  }
  return workers;
});

const waitForVerifiedWorkerProvenance = Effect.fn("SafeDeploy.waitForWorkerProvenance")(function* (
  context: unknown,
  input: {
    readonly accountId: string;
    readonly scriptName: string;
    readonly previousDeploymentId: string | null;
    readonly previousVersionId: string | null;
    readonly previousAllocation: ActiveWorkerDeployment["allocation"];
    readonly persistedVersionId: string | null;
    readonly persistedDeploymentId: string | null;
    readonly expectedSecretRemovals: number;
    readonly maxScriptDeployments?: number | undefined;
    readonly requireChange?: boolean | undefined;
    readonly maxAttempts?: number | undefined;
  },
) {
  const maxAttempts = Math.max(1, input.maxAttempts ?? 12);
  let lookupFailed = false;
  let lastReason = "unavailable";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const lookup = yield* fetchWorkerDeployment(context, input.accountId, input.scriptName, 20);
    lookupFailed = !lookup.ok && !lookup.notFound;
    if (!lookup.ok) {
      lastReason = lookup.error;
    } else {
      const provenance = verifyWorkerApplyProvenance({
        previousDeploymentId: input.previousDeploymentId,
        previousVersionId: input.previousVersionId,
        previousAllocation: input.previousAllocation,
        persistedVersionId: input.persistedVersionId,
        persistedDeploymentId: input.persistedDeploymentId,
        expectedSecretRemovals: input.expectedSecretRemovals,
        maxScriptDeployments: input.maxScriptDeployments,
        requireChange: input.requireChange,
        deployments: lookup.deployments,
      });
      if (provenance.ok) return provenance;
      lastReason = provenance.reason;
      if (!provenance.retryable) return provenance;
    }
    if (attempt < maxAttempts) yield* Effect.sleep("2 seconds");
  }
  return { ok: false as const, retryable: false, reason: lastReason, lookupFailed };
});

const applyWorkerRollbacks = Effect.fn("SafeDeploy.applyWorkerRollbacks")(function* (input: {
  readonly context: Context.Context<State>;
  readonly stack: { readonly name: string; readonly stage: string };
  readonly fqnByLogicalId: ReadonlyMap<string, string>;
  readonly workers: ReadonlyArray<PlannedWorkerRollback>;
  readonly reason: string;
  readonly force: boolean;
  readonly lease?: ActiveMutationLease | undefined;
  readonly recoveryMarker: {
    readonly kind: "pending" | "file";
    readonly receipt: ApplyReceipt;
  };
}) {
  const receipts = yield* receiptsFor(input.context, input.stack);
  for (const worker of input.workers) {
    if (!input.fqnByLogicalId.has(worker.logicalId)) {
      return yield* new SafeDeployError({
        message: `Cannot locate Alchemy state FQN for Worker '${worker.logicalId}' (${worker.scriptName}).`,
      });
    }
  }

  const checkLiveUnchanged = Effect.fnUntraced(function* (worker: PlannedWorkerRollback) {
    const live = yield* fetchWorkerDeployment(
      input.context,
      worker.accountId,
      worker.scriptName,
      1,
    );
    const liveDeploymentId = live.ok ? live.deployments[0]?.id : undefined;
    const matches =
      live.ok &&
      allocationsEqual(live.deployment.allocation, worker.expectedLiveAllocation) &&
      (worker.expectedLiveDeploymentId === undefined ||
        liveDeploymentId === worker.expectedLiveDeploymentId);
    if (matches) return { ok: true as const };
    const observed = live.ok
      ? `${liveDeploymentId ?? "unknown"} (${live.deployment.allocation.map((entry) => `${entry.versionId}@${entry.percentage}%`).join(", ") || "none"})`
      : live.error;
    return { ok: false as const, observed };
  });

  const previousMarker =
    input.recoveryMarker.kind === "file"
      ? yield* receipts.loadFileRecovery
      : yield* receipts.loadPending;
  const persistMarker = () =>
    input.recoveryMarker.kind === "file"
      ? receipts.saveFileRecovery(input.recoveryMarker.receipt)
      : receipts.saveRollingBack(input.recoveryMarker.receipt);
  const restoreMarker = () =>
    input.recoveryMarker.kind === "file"
      ? receipts.restoreFileRecovery(previousMarker)
      : receipts.restorePending(previousMarker);

  const restoreMarkerIfLeaseHeld = Effect.fnUntraced(function* (): Effect.fn.Return<
    { readonly ok: true } | { readonly ok: false; readonly reason: string }
  > {
    let lastError = "unknown error";
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (input.lease) {
        const held = yield* input.lease.checkHeld();
        if (!held.held) {
          return { ok: false, reason: held.detail };
        }
      }
      const write = yield* restoreMarker().pipe(
        Effect.as({ ok: true as const }),
        Effect.catch((error) =>
          Effect.succeed({
            ok: false as const,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
      if (write.ok) return { ok: true };
      lastError = write.error;
      if (attempt < 3) yield* Effect.sleep("500 millis");
    }
    return { ok: false, reason: lastError };
  });

  let markedRollingBack = false;
  for (let index = 0; index < input.workers.length; index++) {
    const worker = input.workers[index]!;
    if (input.lease) {
      const leaseCheck = yield* input.lease.checkHeld();
      if (!leaseCheck.held) {
        return yield* new SafeDeployError({
          message: `${leaseCheck.detail} Aborting rollback before shifting '${worker.scriptName}'.`,
        });
      }
    }
    const fqn = input.fqnByLogicalId.get(worker.logicalId)!;
    // Invalidate Alchemy's Worker hash & versionId before shifting Cloudflare traffic so even
    // an interrupted rollback forces the next deploy to reconcile desired code cleanly.
    yield* receipts.invalidate(fqn, worker.snapshot);

    // Re-check lease ownership AND live deployment provenance AFTER invalidation and before
    // persisting the rolling-back marker so an out-of-band deploy/canary is never overwritten.
    if (input.lease) {
      const leaseCheck = yield* input.lease.checkHeld();
      if (!leaseCheck.held) {
        return yield* new SafeDeployError({
          message: `${leaseCheck.detail} Aborting rollback immediately before shifting '${worker.scriptName}'.`,
        });
      }
    }
    const preMarkerCheck = yield* checkLiveUnchanged(worker);
    if (!preMarkerCheck.ok) {
      return yield* new SafeDeployError({
        message: `Refusing to shift '${worker.scriptName}': live Cloudflare deployment changed between rollback planning and execution (observed ${preMarkerCheck.observed}). Re-inspect live traffic and retry.`,
      });
    }

    // Persist the recovery marker before EVERY first traffic shift (shared or file-based), then
    // immediately re-verify lease ownership and live deployment after the remote state write so a
    // concurrent deployment arriving during marker persistence cannot be overwritten.
    if (!markedRollingBack) {
      yield* persistMarker();
      markedRollingBack = true;

      if (input.lease) {
        const postMarkerLease = yield* input.lease.checkHeld();
        if (!postMarkerLease.held) {
          return yield* new SafeDeployError({
            message: `${postMarkerLease.detail} Aborting rollback after persisting rolling-back marker.`,
          });
        }
      }
      const postMarkerCheck = yield* checkLiveUnchanged(worker);
      if (!postMarkerCheck.ok) {
        const restored = yield* restoreMarkerIfLeaseHeld();
        const pendingNote = restored.ok
          ? "Restored prior recovery state; re-inspect live traffic and retry."
          : `Failed to restore prior recovery state (${restored.reason}); shared state still holds 'rolling-back' — resolve with \`deploy:rollback\` after inspecting live traffic.`;
        return yield* new SafeDeployError({
          message: `Refusing to shift '${worker.scriptName}': live Cloudflare deployment changed while persisting rollback marker (observed ${postMarkerCheck.observed}). ${pendingNote}`,
        });
      }
    }

    const targetSummary = worker.targetVersions
      .map((entry) => `${entry.versionId}@${entry.percentage}%`)
      .join(", ");
    printLine(`Rolling back ${worker.scriptName} (${worker.liveVersionId} -> ${targetSummary})...`);
    // Send a single unretried deployment POST while capturing the raw HTTP status so transient
    // 5xx/408/network failures can never trigger unguarded retries or clear the recovery marker.
    const postOutcome = yield* sendRollbackDeploymentOnce({
      context: input.context,
      accountId: worker.accountId,
      scriptName: worker.scriptName,
      force: input.force,
      versions: worker.targetVersions,
      reason: input.reason,
    });
    if (!postOutcome.ok) {
      if (index === 0 && markedRollingBack && postOutcome.definitiveRejection) {
        // On a definitive first-request rejection (e.g. HTTP 400 DurableObjectExportNotInCode),
        // restore prior recovery state only after verifying live traffic is unchanged & lease held.
        const unchanged = yield* checkLiveUnchanged(worker);
        if (unchanged.ok) {
          const restored = yield* restoreMarkerIfLeaseHeld();
          if (!restored.ok) {
            const original =
              postOutcome.error instanceof Error
                ? postOutcome.error.message
                : String(postOutcome.error);
            return yield* new SafeDeployError({
              message: `Cloudflare rejected rollback of '${worker.scriptName}' (${original}), and restoring prior recovery state failed (${restored.reason}); shared state still holds 'rolling-back'.`,
            });
          }
        }
      }
      return yield* postOutcome.error;
    }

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

const verifySandboxBuildStamp = (contextDir?: string) => {
  const scriptPath = NodePath.join(REPO_ROOT, "infra/plana/scripts/pack-sandbox-t3.ts");
  const args = contextDir
    ? [scriptPath, "--verify-only", "--context", contextDir]
    : [scriptPath, "--verify-only"];
  NodeChildProcess.execFileSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
};

const hashDirectory = (dirPath: string): string => {
  const files: Array<string> = [];
  const walk = (current: string) => {
    for (const entry of NodeFS.readdirSync(current, { withFileTypes: true })) {
      const full = NodePath.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in sandbox build context: ${full}`);
      }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(dirPath);
  files.sort();
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files) {
    hash.update(NodePath.relative(dirPath, file));
    hash.update("\0");
    hash.update(NodeFS.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
};

const getSandboxImageContextEnv = (): string | undefined => process.env.PLANA_SANDBOX_IMAGE_CONTEXT;

const setSandboxImageContextEnv = (value: string | undefined) => {
  if (value === undefined) {
    delete process.env.PLANA_SANDBOX_IMAGE_CONTEXT;
  } else {
    process.env.PLANA_SANDBOX_IMAGE_CONTEXT = value;
  }
};

const isLocalPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
};

const withSandboxPackLock = <T>(fn: () => T): T => {
  const lockPath = NodePath.join(REPO_ROOT, "infra/plana/.alchemy/stamps/sandbox-t3.lock");
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  const nowMs = () => DateTime.nowUnsafe().epochMilliseconds;
  const token = `${process.pid}:${nowMs()}:${NodeCrypto.randomBytes(6).toString("hex")}`;
  const deadline = nowMs() + 5 * 60_000;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = NodeFS.openSync(lockPath, "wx");
      try {
        NodeFS.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, token })}\n`);
      } finally {
        NodeFS.closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      try {
        const raw = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as { pid?: unknown };
        if (typeof raw.pid === "number" && !isLocalPidAlive(raw.pid)) {
          NodeFS.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lockfile mid-write or disappeared; retry shortly.
      }
      if (nowMs() >= deadline) {
        throw new Error(`Timed out waiting for sandbox pack lock (${lockPath}).`, { cause: error });
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const current = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as { token?: unknown };
      if (current.token === token) {
        NodeFS.rmSync(lockPath, { force: true });
      }
    } catch {
      // Already removed.
    }
  }
};

// Copy the sandbox build context into a content-addressed snapshot and verify the checkout
// build stamp against the copied artifacts so concurrent packs cannot mutate prod inputs.
const snapshotVerifiedSandboxContext = (): string =>
  withSandboxPackLock(() => {
    const sourceDir = NodePath.join(REPO_ROOT, "infra/plana/sandbox-image");
    const contextsRoot = NodePath.join(REPO_ROOT, "infra/plana/.alchemy/contexts");
    NodeFS.mkdirSync(contextsRoot, { recursive: true });
    const stagingDir = NodePath.join(
      contextsRoot,
      `.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
    );
    let promoted = false;
    try {
      NodeFS.cpSync(sourceDir, stagingDir, { recursive: true });
      verifySandboxBuildStamp(stagingDir);
      const contextHash = hashDirectory(stagingDir);
      const targetDir = NodePath.join(contextsRoot, contextHash);
      if (NodeFS.existsSync(targetDir)) {
        if (hashDirectory(targetDir) !== contextHash) {
          throw new Error(
            `Existing sandbox context snapshot '${targetDir}' failed integrity verification.`,
          );
        }
        return targetDir;
      }
      try {
        NodeFS.renameSync(stagingDir, targetDir);
        promoted = true;
      } catch (error) {
        if (NodeFS.existsSync(targetDir) && hashDirectory(targetDir) === contextHash) {
          return targetDir;
        }
        throw error;
      }
      return targetDir;
    } finally {
      if (!promoted) {
        NodeFS.rmSync(stagingDir, { recursive: true, force: true });
      }
    }
  });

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

const verifyRollback = (checks: ReadonlyArray<SmokeCheckSpec>) =>
  runSmokeChecks(checks).pipe(Effect.provide(FetchHttpClient.layer));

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
  readonly lockKey: string;
  readonly ownerId: string;
  readonly checkHeld: () => Effect.Effect<{ readonly held: boolean; readonly detail: string }>;
}

const assignEnv = (entries: Readonly<Record<string, string>>) => {
  Object.assign(process.env, entries);
};

const swapEnvVar = (key: string, value: string | undefined): string | undefined => {
  const previous = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  return previous;
};

// Keeps emergency rollback, drift, lease acquisition, and teardown independent of remote Braintrust availability.
const withSkipPromptFetch = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => swapEnvVar("PLANA_SKIP_PROMPT_FETCH", "1")),
    () => effect,
    (previous) => Effect.sync(() => void swapEnvVar("PLANA_SKIP_PROMPT_FETCH", previous)),
  );

const formatLostLease = (
  lockKey: string,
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
    return `Mutation lease '${lockKey}' expired at ${check.holder.expiresAt}.`;
  }
  if (check.holder) {
    return `Mutation lease '${lockKey}' was taken over by owner ${check.holder.ownerId} (commit ${check.holder.commitSha.slice(0, 10)}, expires ${check.holder.expiresAt}).`;
  }
  return `Mutation lease '${lockKey}' is no longer held.`;
};

const LEASE_RENEW_RETRY_DELAY_MS = 30_000;
const LEASE_EXPIRY_SAFETY_MARGIN_MS = 90_000;

const monotonicNowMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

// Serializes mutating operations across operators and CI via an atomic Cloudflare D1 CAS lease
// evaluated against D1's server clock. Enforces an independent monotonic safety deadline derived
// from pre-request time + server-reported remaining TTL, actively interrupts in-flight work on
// loss, and awaits full worker shutdown before releasing the lease.
const withMutationLease = Effect.fn("SafeDeploy.withMutationLease")(function* <A, E, R>(
  input: {
    readonly stackName: string;
    readonly stage: string;
    readonly entrypoint: string;
    readonly commitSha: string;
    readonly breakLease: boolean;
  },
  body: (lease: ActiveMutationLease) => Effect.Effect<A, E, R>,
) {
  const stack = yield* Alchemist.importStack(input.entrypoint);
  const built = yield* withSkipPromptFetch(buildWithoutProgram(stack, { stage: input.stage }));
  const cfEnv = yield* Effect.flatten(CloudflareEnvironment.CloudflareEnvironment).pipe(
    Effect.provideContext(built.context as never),
  );
  const store = yield* openCloudflareLeaseStore({
    accountId: cfEnv.accountId,
    context: built.context,
  });
  const lockKey = mutationLockKey(input.stackName, input.stage);
  const ownerId = NodeCrypto.randomUUID();

  return yield* withAcquiredLease(
    store,
    {
      lockKey,
      ownerId,
      commitSha: input.commitSha,
      breakLease: input.breakLease,
    },
    (error) =>
      Effect.sync(() => {
        printError(
          `Warning: could not release mutation lease '${lockKey}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }),
    Effect.fnUntraced(function* (acquisition) {
      if (!acquisition.acquired) {
        const holderDesc = acquisition.holder
          ? `owner ${acquisition.holder.ownerId}, commit ${acquisition.holder.commitSha.slice(0, 10)}, expires ${acquisition.holder.expiresAt}`
          : "another active run";
        return yield* new SafeDeployError({
          message: `Another deploy or rollback holds the mutation lease '${lockKey}' (${holderDesc}). Wait for it to finish or pass --break-lease only after confirming no other run is active.`,
        });
      }

      const computeSafeDeadlineMs = (
        reqStartMs: number,
        leaseRecord: { readonly expiresAtMs: number; readonly serverNowMs: number },
      ) => {
        const serverRemainingMs = Math.max(0, leaseRecord.expiresAtMs - leaseRecord.serverNowMs);
        return reqStartMs + Math.max(0, serverRemainingMs - LEASE_EXPIRY_SAFETY_MARGIN_MS);
      };

      const lostReasonRef = yield* Ref.make<string | null>(null);
      const lossDeferred = yield* Deferred.make<string>();
      const safeDeadlineRef = yield* Ref.make(
        computeSafeDeadlineMs(acquisition.acquireStartMs, acquisition.lease),
      );
      const signalLoss = Effect.fnUntraced(function* (reason: string) {
        yield* Ref.set(lostReasonRef, reason);
        yield* Deferred.succeed(lossDeferred, reason);
      });

      // Independent monotonic deadline watchdog fires even while a renewal HTTP call is hung.
      const deadlineWatch = yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (true) {
            const deadlineMs = yield* Ref.get(safeDeadlineRef);
            const remainingMs = deadlineMs - monotonicNowMs();
            if (remainingMs <= 0) {
              yield* signalLoss(
                `Mutation lease '${lockKey}' reached its monotonic safety deadline without a confirmed renewal.`,
              );
              return;
            }
            yield* Effect.sleep(Math.min(remainingMs, 15_000));
          }
        }),
      );

      const heartbeat = yield* Effect.forkScoped(
        Effect.gen(function* () {
          let nextDelayMs = MUTATION_LEASE_RENEW_INTERVAL_MS;
          while (true) {
            const remainingSafeMs = (yield* Ref.get(safeDeadlineRef)) - monotonicNowMs();
            if (remainingSafeMs <= 0) return;
            yield* Effect.sleep(Math.max(1_000, Math.min(nextDelayMs, remainingSafeMs)));
            const reqStartMs = monotonicNowMs();
            const outcome = yield* store.renew(lockKey, ownerId).pipe(
              Effect.map((result) => ({ ok: true as const, result })),
              Effect.catch((error) =>
                Effect.succeed({
                  ok: false as const,
                  error: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
            if (outcome.ok) {
              if (outcome.result.held) {
                yield* Ref.set(
                  safeDeadlineRef,
                  computeSafeDeadlineMs(reqStartMs, outcome.result.lease),
                );
                nextDelayMs = MUTATION_LEASE_RENEW_INTERVAL_MS;
                continue;
              }
              yield* signalLoss(formatLostLease(lockKey, outcome.result));
              return;
            }
            const remainingAfterErrMs = (yield* Ref.get(safeDeadlineRef)) - monotonicNowMs();
            if (remainingAfterErrMs <= 0) {
              yield* signalLoss(
                `Unable to renew mutation lease '${lockKey}' before safety deadline (${outcome.error}).`,
              );
              return;
            }
            printError(
              `Warning: transient mutation lease renewal error for '${lockKey}' (retrying in ${Math.min(30, Math.ceil(remainingAfterErrMs / 1000))}s): ${outcome.error}`,
            );
            nextDelayMs = Math.min(LEASE_RENEW_RETRY_DELAY_MS, remainingAfterErrMs);
          }
        }),
      );

      const lease: ActiveMutationLease = {
        lockKey,
        ownerId,
        checkHeld: Effect.fn("SafeDeploy.checkLeaseHeld")(function* () {
          const priorLoss = yield* Ref.get(lostReasonRef);
          if (priorLoss !== null) {
            return { held: false, detail: priorLoss };
          }
          if (monotonicNowMs() >= (yield* Ref.get(safeDeadlineRef))) {
            const detail = `Mutation lease '${lockKey}' reached its monotonic safety deadline without a confirmed renewal.`;
            yield* signalLoss(detail);
            return { held: false, detail };
          }
          const check = yield* store.checkHeld(lockKey, ownerId).pipe(
            Effect.map((result) =>
              result.held
                ? { held: true, detail: "" }
                : { held: false, detail: formatLostLease(lockKey, result) },
            ),
            Effect.catch((error) =>
              Effect.succeed({
                held: false,
                detail: `Unable to verify mutation lease '${lockKey}': ${error instanceof Error ? error.message : String(error)}`,
              }),
            ),
          );
          if (!check.held) {
            yield* signalLoss(check.detail);
          }
          return check;
        }),
      };

      const watchLoss = Deferred.await(lossDeferred).pipe(
        Effect.flatMap(
          (detail) => new SafeDeployError({ message: `${detail} Aborted in-flight mutation.` }),
        ),
      );

      // Fork work + loss watcher explicitly and await workFiber's interruption BEFORE the outer
      // withAcquiredLease finalizer releases the D1 lease so no concurrent operator acquires early.
      const workFiber = yield* Effect.forkChild(body(lease));
      const lossFiber = yield* Effect.forkChild(watchLoss);

      const stopFibers = Fiber.interrupt(workFiber).pipe(
        Effect.andThen(Fiber.interrupt(lossFiber)),
        Effect.andThen(Fiber.interrupt(heartbeat)),
        Effect.andThen(Fiber.interrupt(deadlineWatch)),
      );

      return yield* Effect.raceFirst(Fiber.join(workFiber), Fiber.join(lossFiber)).pipe(
        Effect.ensuring(stopFibers),
      );
    }),
  );
});

// Derives per-PR signing keys from shared master preview secrets before planning so master keys
// never enter Worker bindings and Policy, SandboxWake, and Relay share matching PR-scoped keys.
const preparePreviewStageSecrets = Effect.fn("SafeDeploy.preparePreviewStageSecrets")(
  function* (input: { readonly stage: string; readonly requirePolicySigningKey: boolean }) {
    if (!isEphemeralPreviewStage(input.stage)) return;
    const policyTarget = resolveStackTarget("policy")!;
    const policyEntrypoint = NodePath.join(REPO_ROOT, policyTarget.entrypoint);
    const policyDir = NodePath.join(REPO_ROOT, policyTarget.packageDir);

    yield* withSkipPromptFetch(
      withWorkingDir(
        policyDir,
        Effect.gen(function* () {
          const stack = yield* Alchemist.importStack(policyEntrypoint);
          const built = yield* buildWithoutProgram(stack, { stage: input.stage });
          const readMaster = (name: string) =>
            Config.option(Config.Redacted(name)).pipe(
              Effect.provideContext(built.context as never),
              Effect.map(Option.filter((v) => Redacted.value(v).trim().length > 0)),
            );
          const masterPolicyKey = yield* readMaster("PLANA_PREVIEW_POLICY_SIGNING_KEY");
          const masterBackupKey = yield* readMaster("PLANA_PREVIEW_SANDBOX_BACKUP_KEY");

          if (input.requirePolicySigningKey && Option.isNone(masterPolicyKey)) {
            return yield* new SafeDeployError({
              message: `Missing required PLANA_PREVIEW_POLICY_SIGNING_KEY for preview stage '${input.stage}'. Configure it in dev Infisical path '/' before deploying a preview so Policy and Relay can authenticate internal requests.`,
            });
          }

          const derivedPolicyKey = Option.isSome(masterPolicyKey)
            ? Redacted.value(
                yield* scopePreviewPolicySigningKey(input.stage, masterPolicyKey.value),
              )
            : "";
          const derivedBackupKey = Option.isSome(masterBackupKey)
            ? Redacted.value(
                yield* scopeSandboxBackupKeyForStage(input.stage, masterBackupKey.value),
              )
            : "";

          assignEnv({
            PLANA_PREVIEW_STAGE_POLICY_SIGNING_KEY: derivedPolicyKey,
            // Overwrite PLANA_PREVIEW_POLICY_SIGNING_KEY in this process so T3CodeRelay (which reads
            // PLANA_PREVIEW_POLICY_SIGNING_KEY on pr-<n> stages) binds the exact same per-stage key
            // instead of the master preview secret, and clear PLANA_POLICY_SIGNING_KEY.
            PLANA_PREVIEW_POLICY_SIGNING_KEY: derivedPolicyKey,
            PLANA_POLICY_SIGNING_KEY: "",
            PLANA_PREVIEW_STAGE_SANDBOX_BACKUP_KEY: derivedBackupKey,
            PLANA_PREVIEW_SANDBOX_BACKUP_KEY: "",
          });
        }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
      ),
    );
  },
);

// Supplement Alchemy's native Drift.scan with live Cloudflare Worker deployment comparison so a
// code-only Worker rollback (which invalidates versionId) is always flagged as drift.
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
    if (!accountId || !scriptName) {
      mismatches.push(
        `[${resource.logicalId}] Alchemy state is missing Worker identity (accountId/scriptName) — cannot verify live deployment`,
      );
      continue;
    }

    const live = yield* fetchWorkerDeployment(scan.context, accountId, scriptName);
    const liveDesc = live.ok
      ? live.deployment.allocation
          .map((entry) => `${entry.versionId}@${entry.percentage}%`)
          .join(", ") || "none"
      : `unavailable (${live.error})`;

    const recordedVersionId = readRecordString(resource.actual, "versionId");
    if (!recordedVersionId) {
      mismatches.push(
        `[${resource.logicalId}] Alchemy state has no recorded versionId for '${scriptName}' (likely invalidated by a rollback; live Cloudflare deployment is ${liveDesc}) — reconcile before deploying`,
      );
      continue;
    }

    if (!live.ok) {
      mismatches.push(
        `[${resource.logicalId}] unable to read live deployment for '${scriptName}': ${live.error}`,
      );
      continue;
    }
    const expectedAllocation = [{ versionId: recordedVersionId, percentage: 100 }] as const;
    if (!allocationsEqual(live.deployment.allocation, expectedAllocation)) {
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

  return yield* withSkipPromptFetch(
    withWorkingDir(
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
          printLine(
            `  [${resource.logicalId}] ${resource.status} (${resource.resourceType})${note}`,
          );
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
    ),
  );
});

const checkPendingMatchesBaseline = Effect.fn("SafeDeploy.checkPendingMatchesBaseline")(function* (
  context: unknown,
  pending: ApplyReceipt,
  capturedAllocations?: ReadonlyMap<string, ActiveWorkerDeployment["allocation"]>,
  trackedAbsentIdentities?: ReadonlySet<string>,
) {
  for (const worker of pending.workers) {
    if (!worker.previousVersionId) continue;
    const prevAlloc =
      worker.previousAllocation && worker.previousAllocation.length > 0
        ? worker.previousAllocation
        : [{ versionId: worker.previousVersionId, percentage: 100 }];
    const identityKey = `${worker.accountId}:${worker.scriptName}`;
    const captured = capturedAllocations?.get(identityKey);
    if (captured !== undefined) {
      if (!allocationsEqual(captured, prevAlloc)) {
        return false;
      }
      continue;
    }
    const live = yield* fetchWorkerDeployment(context, worker.accountId, worker.scriptName, 1);
    if (trackedAbsentIdentities?.has(identityKey) && live.ok && live.deployments.length > 0) {
      return yield* new SafeDeployError({
        message: `Inconsistent Cloudflare deployment history for tracked Worker '${worker.logicalId}' (${worker.scriptName}): absent during pre-apply classification but live during receipt reconciliation. Re-run to preserve rollback coverage.`,
      });
    }
    if (!live.ok || !allocationsEqual(live.deployment.allocation, prevAlloc)) {
      return false;
    }
  }
  return true;
});

const verifyReplacedWorkerLive = Effect.fn("SafeDeploy.verifyReplacedWorkerLive")(function* (
  context: unknown,
  identity: {
    readonly accountId: string;
    readonly scriptName: string;
    readonly versionId: string;
    readonly deploymentId: string;
  },
  maxAttempts = 12,
) {
  let failure = { lookupFailed: true, reason: "unavailable" };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const live = yield* fetchWorkerDeployment(context, identity.accountId, identity.scriptName, 1);
    const liveId = live.ok ? live.deployments[0]?.id : undefined;
    const expectedAlloc = [{ versionId: identity.versionId, percentage: 100 }] as const;
    if (
      live.ok &&
      liveId === identity.deploymentId &&
      allocationsEqual(live.deployment.allocation, expectedAlloc)
    ) {
      return { ok: true as const };
    }
    failure = {
      lookupFailed: !live.ok && !live.notFound,
      reason: live.ok
        ? `expected ${identity.deploymentId} (${identity.versionId}@100%), observed ${liveId ?? "none"}`
        : live.error,
    };
    if (attempt < maxAttempts) yield* Effect.sleep("2 seconds");
  }
  return { ok: false as const, ...failure };
});

const pruneObsoleteReplacedReceipts = Effect.fn("SafeDeploy.pruneObsoleteReplacedReceipts")(
  function* (input: {
    readonly store: ReturnType<typeof rollbackStore>;
    readonly targetName: StackTargetName;
    readonly stage: string;
    readonly replacedLogicalIds: ReadonlySet<string>;
  }) {
    if (input.replacedLogicalIds.size === 0) return;
    const currentConfirmed = yield* input.store.load;
    if (currentConfirmed) {
      const pruned = pruneReplacedWorkersFromReceipt(currentConfirmed, input.replacedLogicalIds);
      if (pruned === undefined) {
        yield* input.store.clearConfirmed();
        removeLocalReceipt(input.targetName, input.stage);
      } else if (pruned.workers.length !== currentConfirmed.workers.length) {
        yield* input.store.save(pruned);
        saveLocalReceipt(pruned);
      }
    }
    const currentPending = yield* input.store.loadPending;
    if (currentPending) {
      const prunedPending = pruneReplacedWorkersFromReceipt(
        currentPending,
        input.replacedLogicalIds,
      );
      if (prunedPending === undefined) {
        yield* input.store.clearPending();
      } else if (prunedPending.workers.length !== currentPending.workers.length) {
        yield* input.store.restorePending(prunedPending);
      }
    }
    const currentFileRecovery = yield* input.store.loadFileRecovery;
    if (currentFileRecovery) {
      const prunedFile = pruneReplacedWorkersFromReceipt(
        currentFileRecovery,
        input.replacedLogicalIds,
      );
      if (prunedFile === undefined) {
        yield* input.store.clearFileRecovery();
      } else if (prunedFile.workers.length !== currentFileRecovery.workers.length) {
        yield* input.store.restoreFileRecovery(prunedFile);
      }
    }
  },
);

const verifyReplacementWithAnchor = Effect.fn("SafeDeploy.verifyReplacementWithAnchor")(
  function* (input: {
    readonly context: unknown;
    readonly store: ReturnType<typeof rollbackStore>;
    readonly fqn: string;
    readonly identity: {
      readonly accountId: string;
      readonly scriptName: string;
      readonly versionId: string;
      readonly deploymentId: string;
    };
    readonly anchor: ReplacementAnchor;
    readonly maxAttempts: number;
  }) {
    if (
      (input.anchor.accountId !== null && input.identity.accountId !== input.anchor.accountId) ||
      (input.anchor.scriptName !== null && input.identity.scriptName !== input.anchor.scriptName)
    ) {
      return {
        ok: false as const,
        lookupFailed: false,
        reason: `replacement Worker identity '${input.identity.accountId}/${input.identity.scriptName}' does not match recorded provenance anchor '${input.anchor.accountId ?? "*"}/${input.anchor.scriptName ?? "*"}'`,
      };
    }
    if (input.anchor.requireUnchanged === true) {
      if (input.anchor.previousDeploymentId === null || input.anchor.previousVersionId === null) {
        return {
          ok: false as const,
          lookupFailed: false,
          reason: "cleanup-only replacement anchor is missing its verified deployment identity",
        };
      }
      const expectedFull = [
        { versionId: input.anchor.previousVersionId, percentage: 100 },
      ] as const;
      if (
        input.identity.versionId !== input.anchor.previousVersionId ||
        input.identity.deploymentId !== input.anchor.previousDeploymentId ||
        !allocationsEqual(input.anchor.previousAllocation, expectedFull)
      ) {
        return {
          ok: false as const,
          lookupFailed: false,
          reason: `cleanup-only replacement expected unchanged ${input.anchor.previousDeploymentId} (${input.anchor.previousVersionId}@100%), observed ${input.identity.deploymentId} (${input.identity.versionId})`,
        };
      }
    }
    const postState = yield* input.store.readWorkerDeploymentState(input.fqn, {
      accountId: input.identity.accountId,
      scriptName: input.identity.scriptName,
    });
    const newSecretSet = new Set(postState.secretNames);
    const expectedSecretRemovals = input.anchor.previousSecretNames.filter(
      (name) => !newSecretSet.has(name),
    ).length;
    // Only version-2 cycle-stub anchors may allow 2 script uploads; unversioned pre-fix anchors
    // default to 1 script upload so overly permissive legacy intents cannot accept extra uploads.
    const maxScriptDeployments =
      input.anchor.previousDeploymentId === null &&
      input.anchor.allowPrecreate === true &&
      input.anchor.precreatePolicyVersion === 2
        ? 2
        : 1;
    // Only explicitly verified cleanup-only anchors (`requireUnchanged: true`) may succeed
    // unchanged; forward-recovery anchors must observe a new verified deployment so an
    // interrupted --force retry before apply can never legitimize a rejected deployment.
    const requireChange = input.anchor.requireUnchanged !== true;
    const provenance = yield* waitForVerifiedWorkerProvenance(input.context, {
      accountId: input.identity.accountId,
      scriptName: input.identity.scriptName,
      previousDeploymentId: input.anchor.previousDeploymentId,
      previousVersionId: input.anchor.previousVersionId,
      previousAllocation: input.anchor.previousAllocation,
      persistedVersionId: input.identity.versionId,
      persistedDeploymentId: input.identity.deploymentId,
      expectedSecretRemovals,
      maxScriptDeployments,
      requireChange,
      maxAttempts: input.maxAttempts,
    });
    if (!provenance.ok) {
      return {
        ok: false as const,
        lookupFailed: "lookupFailed" in provenance && provenance.lookupFailed,
        reason: provenance.reason,
      };
    }
    return { ok: true as const };
  },
);

// Reconciles a persisted Worker replacement intent left by an interrupted deploy (including when a
// retry plans `noop`), pruning obsolete receipts once the new Worker identity is verified live.
const reconcilePriorReplacementIntent = Effect.fn("SafeDeploy.reconcilePriorReplacementIntent")(
  function* (input: {
    readonly context: unknown;
    readonly store: ReturnType<typeof rollbackStore>;
    readonly targetName: StackTargetName;
    readonly stage: string;
    readonly lease?: ActiveMutationLease | undefined;
    readonly dryRun: boolean;
    readonly force?: boolean | undefined;
    readonly recreatingFqns?: ReadonlySet<string> | undefined;
    readonly updatingFqns?: ReadonlySet<string> | undefined;
  }) {
    const intent = yield* input.store.loadReplacementIntent;
    if (!intent) {
      return { ok: true as const, resumedReplacements: [] as ReadonlyArray<ReplacedWorkerRef> };
    }

    const completedIds = new Set<string>();
    const resumedReplacements: Array<ReplacedWorkerRef> = [];
    for (const replaced of intent.workers) {
      const identity = yield* input.store.readWorkerIdentity(replaced.fqn);
      const stillAtOldIdentity =
        replaced.previousScriptName !== undefined &&
        identity.scriptName === replaced.previousScriptName &&
        (replaced.previousAccountId === undefined ||
          identity.accountId === replaced.previousAccountId) &&
        (replaced.previousVersionId === undefined ||
          identity.versionId === replaced.previousVersionId) &&
        (replaced.previousDeploymentId === undefined ||
          identity.deploymentId === replaced.previousDeploymentId);
      if (stillAtOldIdentity) {
        continue;
      }
      const canResumeViaPlan =
        input.recreatingFqns?.has(replaced.fqn) === true ||
        (input.force === true && input.updatingFqns?.has(replaced.fqn) === true);
      if (
        !identity.accountId ||
        !identity.scriptName ||
        !identity.versionId ||
        !identity.deploymentId
      ) {
        if (canResumeViaPlan) {
          resumedReplacements.push({
            logicalId: replaced.logicalId,
            fqn: replaced.fqn,
            previousScriptName: replaced.previousScriptName,
            previousAccountId: replaced.previousAccountId,
            previousVersionId: replaced.previousVersionId,
            previousDeploymentId: replaced.previousDeploymentId,
          });
          continue;
        }
        return {
          ok: false as const,
          reason: `Interrupted Worker replacement for '${replaced.logicalId}' left incomplete state; inspect Cloudflare and re-apply (or pass --force on a forward update) before continuing.`,
        };
      }
      const legacySameNameWithoutAnchor =
        replaced.anchor === undefined &&
        replaced.previousScriptName !== undefined &&
        identity.scriptName === replaced.previousScriptName;
      const verified = legacySameNameWithoutAnchor
        ? yield* verifyReplacedWorkerLive(
            input.context,
            {
              accountId: identity.accountId,
              scriptName: identity.scriptName,
              versionId: identity.versionId,
              deploymentId: identity.deploymentId,
            },
            3,
          )
        : yield* verifyReplacementWithAnchor({
            context: input.context,
            store: input.store,
            fqn: replaced.fqn,
            identity: {
              accountId: identity.accountId,
              scriptName: identity.scriptName,
              versionId: identity.versionId,
              deploymentId: identity.deploymentId,
            },
            anchor: replaced.anchor ?? {
              accountId: identity.accountId,
              scriptName: identity.scriptName,
              previousDeploymentId: null,
              previousVersionId: null,
              previousAllocation: [],
              previousSecretNames: [],
              allowPrecreate: false,
              precreatePolicyVersion: 2,
            },
            maxAttempts: 3,
          });
      if (!verified.ok) {
        if (verified.lookupFailed) {
          return {
            ok: false as const,
            reason: `Cannot verify replacement Worker '${identity.scriptName}': ${verified.reason}`,
          };
        }
        if (canResumeViaPlan) {
          resumedReplacements.push({
            logicalId: replaced.logicalId,
            fqn: replaced.fqn,
            previousScriptName: replaced.previousScriptName,
            previousAccountId: replaced.previousAccountId,
            previousVersionId: replaced.previousVersionId,
            previousDeploymentId: replaced.previousDeploymentId,
          });
          continue;
        }
        return {
          ok: false as const,
          reason: `Interrupted Worker replacement for '${replaced.logicalId}' (${identity.scriptName}) failed verification (${verified.reason}); inspect Cloudflare and re-apply (or pass --force on a forward update) before continuing.`,
        };
      }
      completedIds.add(replaced.logicalId);
    }

    if (input.dryRun) {
      if (completedIds.size > 0) {
        return {
          ok: false as const,
          reason: `Interrupted Worker replacement (${[...completedIds].join(", ")}) already completed in Cloudflare and obsolete rollback receipts still need reconciliation. Run a non-dry-run deploy or rollback first.`,
        };
      }
      return { ok: true as const, resumedReplacements };
    }
    if (input.lease) {
      const leaseCheck = yield* input.lease.checkHeld();
      if (!leaseCheck.held) {
        return { ok: false as const, reason: leaseCheck.detail };
      }
    }
    yield* pruneObsoleteReplacedReceipts({
      store: input.store,
      targetName: input.targetName,
      stage: input.stage,
      replacedLogicalIds: completedIds,
    });
    if (resumedReplacements.length === 0) {
      yield* input.store.clearReplacementIntent();
    }
    if (completedIds.size > 0) {
      printLine(
        `Reconciled previously interrupted Worker replacement (${[...completedIds].join(", ")}) and cleared obsolete rollback receipts.`,
      );
    }
    return { ok: true as const, resumedReplacements };
  },
);

const deploySingleStack = (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly breakLease: boolean;
  readonly detectDrift: boolean;
  readonly skipGitCheck?: boolean | undefined;
  readonly expectedProdHeadSha?: string | undefined;
  readonly skipSmoke: boolean;
  readonly skipBuild: boolean;
  readonly autoRollback: boolean;
  readonly watchSeconds: number;
  readonly intervalSeconds: number;
  readonly urlOverride: string | undefined;
  readonly allow: ReadonlyArray<string>;
  readonly forbidWriteTypes: ReadonlyArray<string>;
  readonly previewDryRun?: boolean;
  readonly existingLease?: ActiveMutationLease | undefined;
}) => {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);
  const mergedAllow = [...input.target.defaultAllow, ...input.allow];

  // Pack sandbox tarball even on dry-run (build stamp makes up-to-date runs near-instant)
  // so Alchemy plans against the exact Docker build context that apply will ship.
  if (input.target.name === "sandbox-wake" && !input.skipBuild) {
    packSandboxTarballIfNeeded(input.force);
  }

  return withWorkingDir(
    workingDir,
    Effect.gen(function* () {
      const commitSha = readGitHeadSha();
      const runDeploy = Effect.fnUntraced(function* (lease: ActiveMutationLease | undefined) {
        // Re-verify prod clean-main state and snapshot the verified sandbox build context INSIDE
        // the mutation lease so concurrent pushes or packs cannot mutate artifacts before apply.
        if (!input.dryRun && input.stage === "prod" && !input.skipGitCheck) {
          yield* Effect.try({
            try: () => verifyProdGitState(input.expectedProdHeadSha),
            catch: (error) =>
              new SafeDeployError({
                message: error instanceof Error ? error.message : String(error),
              }),
          });
        }
        const previousSandboxContext = getSandboxImageContextEnv();
        if (input.stage === "prod" && input.target.name === "sandbox-wake") {
          const snapshotDir = yield* Effect.try({
            try: () => snapshotVerifiedSandboxContext(),
            catch: (error) =>
              new SafeDeployError({
                message: error instanceof Error ? error.message : String(error),
              }),
          });
          setSandboxImageContextEnv(snapshotDir);
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => setSandboxImageContextEnv(previousSandboxContext)),
        );
        if (input.detectDrift) {
          const clean = yield* scanTargetDrift({ target: input.target, stage: input.stage });
          if (!clean) return false;
        }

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
          classifyPlan(snapshot.native, mergedAllow, {
            forbidWriteTypes: input.forbidWriteTypes,
          }),
          input.dryRun,
        );
        if (!shouldApply) return process.exitCode !== 1;

        const plannedReplacedWorkers = extractReplacedWorkers(snapshot.native);
        const cleanupOnlyReplaceNodes = Object.values(snapshot.native.resources).filter(
          isCleanupOnlyWorkerReplace,
        );
        const recreatingFqns = new Set(
          Object.values(snapshot.native.resources)
            .filter(
              (node) =>
                node.resource.Type === "Cloudflare.Worker" &&
                (node.action === "create" ||
                  (node.action === "replace" && !isCleanupOnlyWorkerReplace(node))),
            )
            .map((node) => node.resource.FQN),
        );
        const updatingFqns = new Set(
          Object.values(snapshot.native.resources)
            .filter(
              (node) => node.resource.Type === "Cloudflare.Worker" && node.action === "update",
            )
            .map((node) => node.resource.FQN),
        );
        const deploymentId = NodeCrypto.randomUUID();
        const startedAt = DateTime.formatIso(yield* DateTime.now);
        const store = yield* receiptsFor(snapshot.context, snapshot.stack);

        // Re-verify lease immediately before mutating shared pending state or cloud resources.
        if (lease) {
          const preApplyCheck = yield* lease.checkHeld();
          if (!preApplyCheck.held) {
            printError(`${preApplyCheck.detail} Aborting before apply.`);
            process.exitCode = 1;
            return false;
          }
        }

        // Reconcile any interrupted Worker replacement intent FIRST (including on `noop` retries)
        // so obsolete receipts pointing at deleted Worker scripts are pruned before pending checks.
        const priorReplacement = yield* reconcilePriorReplacementIntent({
          context: snapshot.context,
          store,
          targetName: input.target.name,
          stage: input.stage,
          lease,
          dryRun: false,
          force: input.force,
          recreatingFqns,
          updatingFqns,
        });
        if (!priorReplacement.ok) {
          printError(priorReplacement.reason);
          process.exitCode = 1;
          return false;
        }
        const replacementAnchors = new Map<string, ReplacementAnchor>();
        // Cleanup-only `replace` nodes (`state.status === "replaced"`, `!restart`) only run
        // Alchemy GC to delete the old Worker; verify the replacement Worker is live at 100%
        // before apply and lock that exact verified deployment as its provenance anchor.
        for (const node of cleanupOnlyReplaceNodes) {
          const identity = yield* store.readWorkerIdentity(node.resource.FQN);
          if (
            !identity.accountId ||
            !identity.scriptName ||
            !identity.versionId ||
            !identity.deploymentId
          ) {
            printError(
              `Refusing cleanup-only replacement of '${node.resource.LogicalId}': replacement Worker identity or deployment metadata is incomplete. Push a forward update with --force before deleting the previous generation.`,
            );
            process.exitCode = 1;
            return false;
          }
          const verified = yield* verifyReplacedWorkerLive(
            snapshot.context,
            {
              accountId: identity.accountId,
              scriptName: identity.scriptName,
              versionId: identity.versionId,
              deploymentId: identity.deploymentId,
            },
            3,
          );
          if (!verified.ok) {
            printError(
              `Refusing cleanup-only replacement of '${node.resource.LogicalId}' (${identity.scriptName}): replacement Worker is not verified live (${verified.reason}). Refusing to delete the previous generation; push a forward update with --force first.`,
            );
            process.exitCode = 1;
            return false;
          }
          const preState = yield* store.readWorkerDeploymentState(node.resource.FQN, {
            accountId: identity.accountId,
            scriptName: identity.scriptName,
          });
          replacementAnchors.set(node.resource.FQN, {
            accountId: identity.accountId,
            scriptName: identity.scriptName,
            previousDeploymentId: identity.deploymentId,
            previousVersionId: identity.versionId,
            previousAllocation: [{ versionId: identity.versionId, percentage: 100 }],
            previousSecretNames: [...preState.secretNames],
            requireUnchanged: true,
          });
        }
        // Preserve original saved replacement intent fields over cleanup-only plan retries for
        // the same FQN so `previous*` never gets overwritten with the new Worker's attributes.
        const replacedWorkersByFqn = new Map<string, ReplacedWorkerRef>();
        for (const worker of plannedReplacedWorkers) {
          replacedWorkersByFqn.set(worker.fqn, worker);
        }
        for (const worker of priorReplacement.resumedReplacements) {
          replacedWorkersByFqn.set(worker.fqn, worker);
        }
        // A failed lookup says nothing about replacement state. Misclassifying an in-place
        // update as a replacement would exclude it from rollback capture.
        const trackedAbsentReplacedFqns = new Set<string>();
        const trackedAbsentIdentities = new Set<string>();
        if (input.force) {
          const preExistingPending = yield* store.loadPending;
          const preExistingConfirmed = yield* store.load;
          const preExistingFileRecovery = yield* store.loadFileRecovery;
          const trackedReceipts = [
            preExistingPending &&
            !isPendingAlreadyPromoted(preExistingPending, preExistingConfirmed)
              ? preExistingPending
              : undefined,
            preExistingConfirmed,
            preExistingFileRecovery,
          ].filter((receipt): receipt is ApplyReceipt => receipt !== undefined);
          for (const node of Object.values(snapshot.native.resources)) {
            if (
              node.resource.Type !== "Cloudflare.Worker" ||
              node.action !== "update" ||
              node.state.status !== "replaced" ||
              replacedWorkersByFqn.has(node.resource.FQN)
            ) {
              continue;
            }
            const identity = yield* store.readWorkerIdentity(node.resource.FQN);
            const { accountId, scriptName, versionId, deploymentId } = identity;
            if (accountId && scriptName && versionId && deploymentId) {
              const verified = yield* verifyReplacedWorkerLive(
                snapshot.context,
                { accountId, scriptName, versionId, deploymentId },
                3,
              );
              if (verified.ok) continue;
              if (verified.lookupFailed) {
                return yield* new SafeDeployError({
                  message: `Cannot verify replacement Worker '${scriptName}': ${verified.reason}`,
                });
              }
            }
            if (accountId && scriptName) {
              // When a receipt already tracks this physical Worker (including after rollback
              // invalidation strips versionId/deploymentId), keep it on the ordinary update path.
              const matchesTrackedWorker = trackedReceipts.some((receipt) =>
                receipt.workers.some(
                  (worker) =>
                    worker.logicalId === node.resource.LogicalId &&
                    worker.accountId === accountId &&
                    worker.scriptName === scriptName,
                ),
              );
              if (matchesTrackedWorker) {
                const liveCheck = yield* fetchWorkerDeployment(
                  snapshot.context,
                  accountId,
                  scriptName,
                  1,
                );
                if (!liveCheck.ok && !liveCheck.notFound) {
                  return yield* new SafeDeployError({
                    message: `Cannot verify replacement Worker '${scriptName}': ${liveCheck.error}`,
                  });
                }
                if (liveCheck.ok && liveCheck.deployments.length > 0) {
                  if (!liveCheck.deployment.primaryVersionId || !liveCheck.deployments[0]?.id) {
                    return yield* new SafeDeployError({
                      message: `Malformed Cloudflare deployment history for '${scriptName}': nonempty deployment list is missing deploymentId or active versionId.`,
                    });
                  }
                  continue;
                }
                trackedAbsentReplacedFqns.add(node.resource.FQN);
                trackedAbsentIdentities.add(`${accountId}:${scriptName}`);
              }
            }
            replacedWorkersByFqn.set(node.resource.FQN, extractReplacedWorkerFromNode(node));
          }
        }
        const replacedWorkers = [...replacedWorkersByFqn.values()].toSorted((a, b) =>
          a.logicalId.localeCompare(b.logicalId),
        );
        // Capture an independent pre-apply deployment anchor for any replacement Worker whose
        // planned target script already exists in Cloudflare (including interrupted `replacing`
        // rows). Only confirmed script absence (`WorkerNotFound`) or empty history skips anchoring;
        // transient API errors fail closed before apply.
        const contextAccountId = yield* Effect.serviceOption(
          CloudflareEnvironment.CloudflareEnvironment,
        ).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.undefined,
              onSome: (env) => Effect.map(env, (creds) => creds.accountId),
            }),
          ),
          Effect.provideContext(snapshot.context as never),
        );
        const planNodeByFqn = new Map(
          Object.values(snapshot.native.resources).map((node) => [node.resource.FQN, node]),
        );
        for (const replaced of replacedWorkers) {
          if (replacementAnchors.has(replaced.fqn)) continue;
          const node = planNodeByFqn.get(replaced.fqn);
          const candidate = yield* store.readReplacementCandidate(replaced.fqn);
          const isRestart = node?.action === "replace" && node.restart === true;
          const candidateAppliesToTarget =
            !isRestart &&
            candidate !== undefined &&
            (candidate.status === "replaced" ||
              candidate.status === "replacing" ||
              node?.action === "update");
          const nodeProps = node && "props" in node ? node.props : undefined;
          const plannedName =
            readRecordString(nodeProps, "name") ??
            readRecordString(nodeProps, "workerName") ??
            readRecordString(nodeProps, "scriptName");
          const generatedResumedName =
            !plannedName &&
            candidateAppliesToTarget &&
            !candidate.scriptName &&
            candidate.status === "replacing" &&
            candidate.instanceId
              ? yield* createPhysicalName({
                  id: replaced.logicalId,
                  instanceId: candidate.instanceId,
                  maxLength: 54,
                }).pipe(
                  Effect.map((name) => name.toLowerCase()),
                  Effect.provideService(ResourceContext, {
                    logicalId: replaced.logicalId,
                    fqn: replaced.fqn,
                    instanceId: candidate.instanceId,
                    type: "Cloudflare.Worker",
                  }),
                  Effect.provideService(Stack, snapshot.stack),
                  Effect.provideService(Stage, input.stage),
                )
              : undefined;
          const targetScriptName =
            plannedName ??
            (candidateAppliesToTarget ? (candidate.scriptName ?? generatedResumedName) : undefined);
          // Prioritize the active provider account over any obsolete state row so restarts or
          // cross-account replacements never inspect or anchor against the wrong account.
          const targetAccountId =
            readRecordString(nodeProps, "accountId") ??
            contextAccountId ??
            (candidateAppliesToTarget ? (candidate.accountId ?? undefined) : undefined) ??
            (isRestart ? undefined : replaced.previousAccountId);
          const propsRecord =
            nodeProps && typeof nodeProps === "object"
              ? (nodeProps as Record<string, unknown>)
              : undefined;
          const hasVersionParent =
            typeof propsRecord?.version === "object" &&
            propsRecord.version !== null &&
            "parent" in propsRecord.version &&
            (propsRecord.version as { readonly parent?: unknown }).parent != null;
          const hasPreviewOf =
            typeof propsRecord?.preview === "object" &&
            propsRecord.preview !== null &&
            "of" in propsRecord.preview &&
            (propsRecord.preview as { readonly of?: unknown }).of != null;
          const alreadyPrecreatedStub =
            !isRestart &&
            node !== undefined &&
            "state" in node &&
            node.state !== undefined &&
            typeof node.state === "object" &&
            "status" in node.state &&
            node.state.status === "replacing" &&
            "attr" in node.state &&
            node.state.attr !== undefined;
          // Alchemy only invokes WorkerProvider.precreate for dependency-cycle members that do
          // not already hold a precreated stub (and lack namespace/version.parent/preview.of).
          const allowPrecreate =
            node !== undefined &&
            node.action !== "update" &&
            snapshot.native.cycles.has(replaced.fqn) &&
            !alreadyPrecreatedStub &&
            propsRecord?.namespace == null &&
            !hasVersionParent &&
            !hasPreviewOf;
          // Generated-name fresh replacements do not have an instanceId until Apply mints one;
          // persist a deferred fresh-baseline marker so both post-apply and retry verification
          // enforce strict provenance once the generated script identity is recorded.
          if (!targetAccountId || !targetScriptName) {
            replacementAnchors.set(replaced.fqn, {
              accountId: targetAccountId ?? null,
              scriptName: targetScriptName ?? null,
              previousDeploymentId: null,
              previousVersionId: null,
              previousAllocation: [],
              previousSecretNames: [],
              allowPrecreate,
              precreatePolicyVersion: 2,
            });
            continue;
          }
          const lookup = yield* fetchWorkerDeployment(
            snapshot.context,
            targetAccountId,
            targetScriptName,
            1,
          );
          if (!lookup.ok) {
            if (lookup.notFound) {
              replacementAnchors.set(replaced.fqn, {
                accountId: targetAccountId,
                scriptName: targetScriptName,
                previousDeploymentId: null,
                previousVersionId: null,
                previousAllocation: [],
                previousSecretNames: [],
                allowPrecreate,
                precreatePolicyVersion: 2,
              });
              continue;
            }
            printError(
              `Unable to inspect pre-apply Cloudflare deployment history for replacement Worker '${replaced.logicalId}' (${targetScriptName}): ${lookup.error}. Refusing to apply without provenance anchor.`,
            );
            process.exitCode = 1;
            return false;
          }
          if (lookup.deployments.length === 0) {
            replacementAnchors.set(replaced.fqn, {
              accountId: targetAccountId,
              scriptName: targetScriptName,
              previousDeploymentId: null,
              previousVersionId: null,
              previousAllocation: [],
              previousSecretNames: [],
              allowPrecreate,
              precreatePolicyVersion: 2,
            });
            continue;
          }
          if (trackedAbsentReplacedFqns.has(replaced.fqn)) {
            printError(
              `Inconsistent Cloudflare deployment history for tracked Worker '${replaced.logicalId}' (${targetScriptName}): absent during pre-apply classification but live during anchor lookup. Re-run to preserve rollback coverage.`,
            );
            process.exitCode = 1;
            return false;
          }
          const latestId = lookup.deployments[0]?.id;
          if (!lookup.deployment.primaryVersionId || !latestId) {
            printError(
              `Malformed Cloudflare deployment history for replacement Worker '${replaced.logicalId}' (${targetScriptName}): nonempty deployment list is missing deploymentId or active versionId.`,
            );
            process.exitCode = 1;
            return false;
          }
          const previousSecretNames =
            candidateAppliesToTarget &&
            candidate.accountId === targetAccountId &&
            candidate.scriptName === targetScriptName
              ? [...candidate.secretNames]
              : [];
          replacementAnchors.set(replaced.fqn, {
            accountId: targetAccountId,
            scriptName: targetScriptName,
            previousDeploymentId: latestId,
            previousVersionId: lookup.deployment.primaryVersionId,
            previousAllocation: [...lookup.deployment.allocation],
            previousSecretNames,
            requireChange: true,
          });
        }
        const plannedWorkers = yield* captureWorkerVersions(
          snapshot,
          new Set(replacedWorkers.map((worker) => worker.fqn)),
        );
        const fqnByLogicalId = new Map(
          plannedWorkers.map((worker) => [worker.logicalId, worker.fqn]),
        );

        // Reuse pre-apply captured live allocations for overlapping Worker identities so
        // inconsistent Cloudflare edge reads cannot disagree between capture and baseline check.
        const capturedAllocationsByWorker = new Map(
          plannedWorkers.map((worker) => [
            `${worker.accountId}:${worker.scriptName}`,
            worker.previousAllocation,
          ]),
        );

        // Reconcile any interrupted file-based rollback recovery marker first so a delayed
        // file-based rollback can never overlap a new deploy (while preserving confirmed/pending).
        const existingFileRecovery = yield* store.loadFileRecovery;
        if (existingFileRecovery) {
          const recoveryMatchesBaseline = yield* checkPendingMatchesBaseline(
            snapshot.context,
            existingFileRecovery,
            capturedAllocationsByWorker,
            trackedAbsentIdentities,
          );
          if (!recoveryMatchesBaseline) {
            printError(
              "An interrupted file-based rollback is still in progress and live traffic has not returned to its rollback target. Finish recovery with `deploy:rollback` before starting a new deploy.",
            );
            process.exitCode = 1;
            return false;
          }
          const rollbackChecks = buildSmokeChecks({
            target: input.target.name,
            stage: input.stage,
            outputs: yield* store.outputs,
            urlOverride: input.urlOverride,
          });
          if (
            (input.target.name === "policy" || input.target.name === "relay") &&
            rollbackChecks.length === 0
          ) {
            printError(
              `Cannot verify interrupted file-based rollback for ${input.target.name}/${input.stage} without a deployed service URL. Run \`deploy:rollback ${input.target.name} --stage ${input.stage}\` first.`,
            );
            process.exitCode = 1;
            return false;
          }
          const restored = yield* verifyRollback(rollbackChecks);
          if (!restored) {
            printError(
              `Interrupted file-based rollback for ${input.target.name}/${input.stage} failed health verification — preserving recovery marker and aborting deploy.`,
            );
            process.exitCode = 1;
            return false;
          }
          if (lease) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              printError(`${leaseCheck.detail} Preserving recovery marker and aborting deploy.`);
              process.exitCode = 1;
              return false;
            }
          }
          yield* store.clearFileRecovery();
          printLine(
            `Finalized previously interrupted file-based rollback for ${input.target.name}/${input.stage} before proceeding with deploy.`,
          );
        }

        // Reconcile any existing pending receipt under the mutation lease BEFORE writing a fresh
        // `applying` receipt so an interrupted rollback marker or diverged apply is never erased.
        const existingPending = yield* store.loadPending;
        let unresolvedPending: ApplyReceipt | undefined;
        if (existingPending) {
          const existingConfirmed = yield* store.load;
          const pendingMatchesBaseline = yield* checkPendingMatchesBaseline(
            snapshot.context,
            existingPending,
            capturedAllocationsByWorker,
            trackedAbsentIdentities,
          );
          const pendingCheck = classifyPendingBeforeDeploy({
            pending: existingPending,
            confirmed: existingConfirmed,
            pendingMatchesBaseline,
            force: input.force,
          });
          if (pendingCheck.action === "block") {
            printError(pendingCheck.reason);
            process.exitCode = 1;
            return false;
          }
          // Exclude stale pending receipts whose concrete deploymentId was already promoted to
          // confirmed (never equating missing legacy IDs) so new updates write a fresh receipt.
          const alreadyPromoted = isPendingAlreadyPromoted(existingPending, existingConfirmed);
          if (pendingCheck.action === "proceed" && !pendingMatchesBaseline && !alreadyPromoted) {
            unresolvedPending = existingPending;
          }
          if (pendingCheck.action === "finalize-rollback") {
            const rollbackChecks = buildSmokeChecks({
              target: input.target.name,
              stage: input.stage,
              outputs: yield* store.outputs,
              urlOverride: input.urlOverride,
            });
            if (
              (input.target.name === "policy" || input.target.name === "relay") &&
              rollbackChecks.length === 0
            ) {
              printError(
                `Cannot verify interrupted rollback for ${input.target.name}/${input.stage} without a deployed service URL. Run \`deploy:rollback ${input.target.name} --stage ${input.stage}\` first.`,
              );
              process.exitCode = 1;
              return false;
            }
            const restored = yield* verifyRollback(rollbackChecks);
            if (!restored) {
              printError(
                `Interrupted rollback for ${input.target.name}/${input.stage} failed health verification — preserving rolling-back marker and aborting deploy.`,
              );
              process.exitCode = 1;
              return false;
            }
            if (lease) {
              const leaseCheck = yield* lease.checkHeld();
              if (!leaseCheck.held) {
                printError(
                  `${leaseCheck.detail} Preserving rolling-back marker and aborting deploy.`,
                );
                process.exitCode = 1;
                return false;
              }
            }
            const { ambiguousShift: _ambiguous, ...pendingReceiptBase } = pendingCheck.receipt;
            const finalizedRollback: ApplyReceipt = {
              ...pendingReceiptBase,
              status: "rolled-back",
              rolledBack: true,
            };
            yield* store.save(finalizedRollback);
            yield* store.clearPending();
            saveLocalReceipt(finalizedRollback);
            printLine(
              `Finalized previously interrupted rollback for ${input.target.name}/${input.stage} before proceeding with deploy.`,
            );
          }
        }

        // Persist physical replacement intent separately BEFORE apply so an interrupted
        // verification still reconciles and prunes obsolete receipts on a subsequent `noop` retry.
        if (replacedWorkers.length > 0) {
          const replacementIntent: ReplacementIntent = {
            target: input.target.name,
            stackName: snapshot.stack.name,
            stage: input.stage,
            recordedAt: startedAt,
            workers: replacedWorkers.map((worker: ReplacedWorkerRef) => ({
              logicalId: worker.logicalId,
              fqn: worker.fqn,
              ...(worker.previousScriptName !== undefined
                ? { previousScriptName: worker.previousScriptName }
                : {}),
              ...(worker.previousAccountId !== undefined
                ? { previousAccountId: worker.previousAccountId }
                : {}),
              ...(worker.previousVersionId !== undefined
                ? { previousVersionId: worker.previousVersionId }
                : {}),
              ...(worker.previousDeploymentId !== undefined
                ? { previousDeploymentId: worker.previousDeploymentId }
                : {}),
              ...(replacementAnchors.has(worker.fqn)
                ? { anchor: replacementAnchors.get(worker.fqn)! }
                : {}),
            })),
          };
          yield* store.saveReplacementIntent(replacementIntent);
        }

        // Save in-flight receipt under a separate pending key. During --force recovery of an
        // unresolved pending receipt, preserve its original baselines until a new deployment is
        // verified so an interrupted retry before apply never legitimizes a rejected version.
        if (plannedWorkers.length > 0) {
          const plannedSnapshots: Array<WorkerSnapshot> = plannedWorkers.map((worker) => ({
            logicalId: worker.logicalId,
            scriptName: worker.scriptName,
            accountId: worker.accountId,
            action: worker.action,
            previousVersionId: worker.previousVersionId,
            ...(worker.previousAllocation.length > 0
              ? { previousAllocation: [...worker.previousAllocation] }
              : {}),
            deployedVersionId: null,
            deployedDeploymentId: null,
          }));
          if (unresolvedPending) {
            const preservedIds = new Set(
              unresolvedPending.workers.map((worker) => worker.logicalId),
            );
            const extraWorkers = plannedSnapshots.filter(
              (worker) => !preservedIds.has(worker.logicalId),
            );
            const coveredIds = new Set([
              ...plannedWorkers.map((worker) => worker.logicalId),
              ...replacedWorkers.map((worker) => worker.logicalId),
            ]);
            const coversAllUnresolved = unresolvedPending.workers.every((worker) =>
              coveredIds.has(worker.logicalId),
            );
            if (coversAllUnresolved) {
              yield* store.savePending({
                ...unresolvedPending,
                commitSha,
                appliedAt: startedAt,
                deploymentId,
                workers: [...unresolvedPending.workers, ...extraWorkers],
              });
            } else if (extraWorkers.length > 0) {
              yield* store.savePending({
                ...unresolvedPending,
                workers: [...unresolvedPending.workers, ...extraWorkers],
              });
            }
          } else {
            const applyingReceipt: ApplyReceipt = {
              target: input.target.name,
              stackName: snapshot.stack.name,
              stage: input.stage,
              commitSha,
              appliedAt: startedAt,
              deploymentId,
              status: "applying",
              workers: plannedSnapshots,
            };
            yield* store.savePending(applyingReceipt);
          }
        }

        // Re-verify lease ownership immediately before Alchemist.apply, after all receipt
        // reconciliation and persistence writes have settled, so a takeover during persistence
        // can never proceed into cloud mutations.
        if (lease) {
          const preApplyFinalCheck = yield* lease.checkHeld();
          if (!preApplyFinalCheck.held) {
            printError(`${preApplyFinalCheck.detail} Aborting immediately before apply.`);
            process.exitCode = 1;
            return false;
          }
        }

        const outputs = yield* Alchemist.apply(snapshot);
        printOutputs(outputs);

        // Confirm we still hold the mutation lease before attributing persisted versions or
        // touching rollback receipts (another operator could have used --break-lease).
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

        // During forced recovery of an unresolved pending receipt, keep the live pre-apply
        // deployment as the provenance anchor while carrying the original baseline version and
        // allocation into confirmed/rollback receipts so auto-rollback targets A rather than B.
        const preservedBaselineByWorker = new Map<
          string,
          {
            readonly previousVersionId: string;
            readonly previousAllocation: ActiveWorkerDeployment["allocation"];
          }
        >();
        if (unresolvedPending) {
          for (const prior of unresolvedPending.workers) {
            if (prior.previousVersionId !== null) {
              preservedBaselineByWorker.set(
                `${prior.logicalId}:${prior.accountId}:${prior.scriptName}`,
                {
                  previousVersionId: prior.previousVersionId,
                  previousAllocation: prior.previousAllocation ?? [],
                },
              );
            }
          }
        }

        // Verify deployment provenance against Cloudflare's deployment log since previousDeploymentId
        // so any concurrent out-of-band deployment C is rejected before receipt promotion or auto-rollback.
        const snapshots: Array<WorkerSnapshot> = [];
        let unconfirmedWorkers = false;
        for (const worker of plannedWorkers) {
          const persisted = yield* store.readWorkerDeploymentState(worker.fqn, worker);
          const newSecretSet = new Set(persisted.secretNames);
          const expectedSecretRemovals = worker.previousSecretNames.filter(
            (name) => !newSecretSet.has(name),
          ).length;
          const preservedBaseline = preservedBaselineByWorker.get(
            `${worker.logicalId}:${worker.accountId}:${worker.scriptName}`,
          );
          const receiptPreviousVersionId =
            preservedBaseline?.previousVersionId ?? worker.previousVersionId;
          const receiptPreviousAllocation = preservedBaseline
            ? preservedBaseline.previousAllocation
            : worker.previousAllocation;
          // Ordinary Worker updates and adoptions always upload a new script version; require
          // a newly verified deployment so stale Cloudflare history reads cannot clear recovery.
          const provenance = yield* waitForVerifiedWorkerProvenance(snapshot.context, {
            accountId: worker.accountId,
            scriptName: worker.scriptName,
            previousDeploymentId: worker.previousDeploymentId,
            previousVersionId: worker.previousVersionId,
            previousAllocation: worker.previousAllocation,
            persistedVersionId: persisted.versionId,
            persistedDeploymentId: persisted.deploymentId,
            expectedSecretRemovals,
            requireChange: true,
            maxAttempts: 12,
          });
          if (!provenance.ok) {
            printError(
              `Worker deployment verification failed for '${worker.scriptName}': ${provenance.reason} Preserving prior confirmed receipt and refusing automatic rollback.`,
            );
            unconfirmedWorkers = true;
            snapshots.push({
              logicalId: worker.logicalId,
              scriptName: worker.scriptName,
              accountId: worker.accountId,
              action: worker.action,
              previousVersionId: receiptPreviousVersionId,
              ...(receiptPreviousAllocation.length > 0
                ? { previousAllocation: [...receiptPreviousAllocation] }
                : {}),
              deployedVersionId: null,
              deployedDeploymentId: null,
            });
            continue;
          }
          snapshots.push({
            logicalId: worker.logicalId,
            scriptName: worker.scriptName,
            accountId: worker.accountId,
            action: worker.action,
            previousVersionId: receiptPreviousVersionId,
            ...(receiptPreviousAllocation.length > 0
              ? { previousAllocation: [...receiptPreviousAllocation] }
              : {}),
            deployedVersionId: provenance.versionId,
            deployedDeploymentId: provenance.deploymentId,
          });
        }

        // Independently verify physically replaced Workers against their newly persisted identity
        // (and later invalidate obsolete rollback receipts pointing at the removed script names).
        for (const replaced of replacedWorkers) {
          const identity = yield* store.readWorkerIdentity(replaced.fqn);
          if (
            !identity.accountId ||
            !identity.scriptName ||
            !identity.versionId ||
            !identity.deploymentId
          ) {
            printError(
              `Worker replacement verification failed for '${replaced.logicalId}': Alchemy state is missing new Worker identity or deployment metadata.`,
            );
            unconfirmedWorkers = true;
            continue;
          }
          const anchor: ReplacementAnchor = replacementAnchors.get(replaced.fqn) ?? {
            accountId: identity.accountId,
            scriptName: identity.scriptName,
            previousDeploymentId: null,
            previousVersionId: null,
            previousAllocation: [],
            previousSecretNames: [],
            allowPrecreate: false,
            precreatePolicyVersion: 2,
          };
          const anchored = yield* verifyReplacementWithAnchor({
            context: snapshot.context,
            store,
            fqn: replaced.fqn,
            identity: {
              accountId: identity.accountId,
              scriptName: identity.scriptName,
              versionId: identity.versionId,
              deploymentId: identity.deploymentId,
            },
            anchor,
            maxAttempts: 12,
          });
          if (!anchored.ok) {
            printError(
              `Worker replacement verification failed for '${replaced.logicalId}' (${identity.scriptName}): ${anchored.reason}.`,
            );
            unconfirmedWorkers = true;
          }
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
                deploymentId,
                status: "applied",
                workers: appliedWorkers,
              }
            : undefined;

        if (
          lease &&
          (appliedReceipt ||
            (!unconfirmedWorkers && (plannedWorkers.length > 0 || replacedWorkers.length > 0)))
        ) {
          const leaseCheck = yield* lease.checkHeld();
          if (!leaseCheck.held) {
            printError(
              `${leaseCheck.detail} Preserving rollback receipts and refusing automatic rollback.`,
            );
            process.exitCode = 1;
            return false;
          }
        }

        // Invalidate obsolete rollback receipts referencing physically replaced Workers once the
        // replacement is verified, before writing any new confirmed receipt for other Workers.
        if (!unconfirmedWorkers && replacedWorkers.length > 0) {
          yield* pruneObsoleteReplacedReceipts({
            store,
            targetName: input.target.name,
            stage: input.stage,
            replacedLogicalIds: new Set(replacedWorkers.map((worker) => worker.logicalId)),
          });
          yield* store.clearReplacementIntent();
        }

        let hasRemainingUnresolvedPending = false;
        if (appliedReceipt) {
          yield* store.save(appliedReceipt);
          if (unresolvedPending) {
            const resolvedIds = new Set([
              ...appliedReceipt.workers.map((worker) => worker.logicalId),
              ...replacedWorkers.map((worker) => worker.logicalId),
            ]);
            const remainingUnresolved = unresolvedPending.workers.filter(
              (worker) => !resolvedIds.has(worker.logicalId),
            );
            if (remainingUnresolved.length === 0) {
              yield* store.clearPending();
            } else {
              hasRemainingUnresolvedPending = true;
              yield* store.restorePending({
                ...unresolvedPending,
                workers: remainingUnresolved,
              });
            }
          } else {
            yield* store.clearPending();
          }
          saveLocalReceipt(appliedReceipt);
        } else if (!unconfirmedWorkers && plannedWorkers.length > 0 && !unresolvedPending) {
          yield* store.clearPending();
        }

        if (unconfirmedWorkers) {
          process.exitCode = 1;
          return false;
        }

        if (!input.skipSmoke) {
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
            if (hasRemainingUnresolvedPending) {
              printError(
                "Automatic rollback skipped: other unresolved Workers remain in pending recovery state — inspect and resolve with `deploy:rollback`.",
              );
              process.exitCode = 1;
              return false;
            }
            const liveDeployments = new Map<string, ActiveWorkerDeployment | null>();
            const liveDeploymentIds = new Map<string, string | null>();
            for (const entry of appliedReceipt.workers) {
              const live = yield* fetchWorkerDeployment(
                snapshot.context,
                entry.accountId,
                entry.scriptName,
              );
              liveDeployments.set(entry.logicalId, live.ok ? live.deployment : null);
              liveDeploymentIds.set(
                entry.logicalId,
                live.ok ? (live.deployments[0]?.id ?? null) : null,
              );
            }
            const rollbackPlan = planWorkerRollbacks({
              receipt: appliedReceipt,
              expectedTarget: input.target.name,
              expectedStackName: snapshot.stack.name,
              expectedStage: input.stage,
              liveDeploymentsByLogicalId: liveDeployments,
              liveDeploymentIdsByLogicalId: liveDeploymentIds,
              automatic: true,
              force: false,
              allowedLogicalIds: eligibleAutoRollback,
            });
            if (!rollbackPlan.ok) {
              printError(`Automatic rollback skipped: ${rollbackPlan.reason}`);
              process.exitCode = 1;
              return false;
            }
            printError("Post-deploy verification failed — triggering automatic Worker rollback...");
            yield* applyWorkerRollbacks({
              context: snapshot.context,
              stack: snapshot.stack,
              fqnByLogicalId,
              workers: rollbackPlan.workers,
              reason: `Auto-rollback ${input.target.name}/${input.stage} after failed verification (${commitSha.slice(0, 10)})`,
              // Never force automatic rollbacks: Cloudflare must block if secrets changed.
              force: false,
              lease,
              recoveryMarker: { kind: "pending", receipt: appliedReceipt },
            });
            const restored = yield* verifyRollback(checks);
            if (!restored) return false;
            if (lease) {
              const leaseCheck = yield* lease.checkHeld();
              if (!leaseCheck.held) {
                printError(`${leaseCheck.detail} Preserving rolling-back marker.`);
                process.exitCode = 1;
                return false;
              }
            }
            const rolledBackReceipt: ApplyReceipt = {
              ...appliedReceipt,
              status: "rolled-back",
              rolledBack: true,
            };
            yield* store.save(rolledBackReceipt);
            yield* store.clearPending();
            saveLocalReceipt(rolledBackReceipt);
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
      if (input.existingLease) {
        return yield* runDeploy(input.existingLease);
      }
      return yield* withMutationLease(
        {
          stackName: input.target.stackName,
          stage: input.stage,
          entrypoint,
          commitSha,
          breakLease: input.breakLease,
        },
        (lease) => runDeploy(lease),
      );
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
};

const destroyPreviewStack = (input: {
  readonly target: StackTargetSpec;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly breakLease: boolean;
  readonly existingLease?: ActiveMutationLease | undefined;
}) => {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);

  return withSkipPromptFetch(
    withWorkingDir(
      workingDir,
      Effect.gen(function* () {
        const execute = Effect.fnUntraced(function* (lease: ActiveMutationLease | undefined) {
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
          if (lease) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              return yield* new SafeDeployError({
                message: `${leaseCheck.detail} Aborting preview teardown.`,
              });
            }
          }
          // Compatibility cleanup for older preview stages deployed before PreviewSandboxSweep existed.
          if (input.target.name === "sandbox-wake") {
            const hasSweepResource = Object.values(snapshot.native.deletions).some(
              (node) => node?.resource.Type === "PlanaSandboxWake.PreviewSandboxSweep",
            );
            if (!hasSweepResource) {
              const apiKey = yield* Config.option(
                Config.schema(
                  Schema.RedactedFromValue(Schema.NonEmptyString),
                  "DAYTONA_PREVIEW_CLEANUP_API_KEY",
                ),
              ).pipe(Effect.provideContext(snapshot.context as never));
              if (Option.isNone(apiKey)) {
                return yield* new SafeDeployError({
                  message: `DAYTONA_PREVIEW_CLEANUP_API_KEY is required to sweep preview Daytona sandboxes for ${input.stage}.`,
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
          // Always apply non-dry-run destroy plans under the lease (even with zero planned
          // resource deletions) so Alchemy executes its final `deleteStack` and clears any stale
          // stack outputs left behind by an interrupted teardown.
          if (lease) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              return yield* new SafeDeployError({
                message: `${leaseCheck.detail} Aborting preview teardown apply.`,
              });
            }
          }
          yield* Alchemist.apply(snapshot);
          // Delete both shared receipt stages (and any local preview artifacts) under the preview
          // lease so recreating the same pr-<n> stage never hits stale rollback/pending markers.
          if (lease) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              return yield* new SafeDeployError({
                message: `${leaseCheck.detail} Refusing to clear preview receipts after losing lease.`,
              });
            }
          }
          const receipts = yield* receiptsFor(snapshot.context, snapshot.stack);
          yield* receipts.clearAll();
          removeLocalReceipt(input.target.name, input.stage);
          if (input.target.name === "relay") {
            removeLocalFileBestEffort(
              NodePath.join(REPO_ROOT, `.env.preview-${input.stage}`),
              "preview env file",
            );
          }
        });

        if (input.dryRun) {
          yield* execute(undefined);
          return;
        }
        if (input.existingLease) {
          yield* execute(input.existingLease);
          return;
        }
        yield* withMutationLease(
          {
            stackName: input.target.stackName,
            stage: input.stage,
            entrypoint,
            commitSha: readGitHeadSha(),
            breakLease: input.breakLease,
          },
          (lease) => execute(lease),
        );
      }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
    ),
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
  readonly breakLease: boolean;
  readonly skipSmoke: boolean;
  readonly urlOverride: string | undefined;
}) {
  const entrypoint = NodePath.join(REPO_ROOT, input.target.entrypoint);
  const workingDir = NodePath.join(REPO_ROOT, input.target.packageDir);

  yield* withSkipPromptFetch(
    withWorkingDir(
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
          const priorReplacement = yield* reconcilePriorReplacementIntent({
            context: scan.context,
            store: receipts,
            targetName: input.target.name,
            stage: input.stage,
            lease,
            dryRun: input.dryRun,
          });
          if (!priorReplacement.ok) {
            return yield* new SafeDeployError({ message: priorReplacement.reason });
          }

          let receiptSource:
            | "confirmed"
            | "pending"
            | "rolling-back"
            | "rolling-back-complete"
            | "file"
            | "file-recovery"
            | "file-recovery-complete" = "file";
          let receipt: ApplyReceipt;
          const fileRecovery = yield* receipts.loadFileRecovery;
          const pending = fileRecovery ? undefined : yield* receipts.loadPending;
          if (fileRecovery) {
            const recoveryMatchesBaseline = yield* checkPendingMatchesBaseline(
              scan.context,
              fileRecovery,
            );
            if (recoveryMatchesBaseline) {
              receipt = fileRecovery;
              receiptSource = "file-recovery-complete";
            } else if (input.receiptPath) {
              return yield* new SafeDeployError({
                message: `An interrupted file-based rollback is already in progress for ${input.target.name}/${input.stage}. Run \`deploy:rollback ${input.target.name} --stage ${input.stage}\` (without --receipt) to resolve it first.`,
              });
            } else {
              receipt = fileRecovery;
              receiptSource = "file-recovery";
            }
          } else if (pending?.status === "rolling-back") {
            const pendingMatchesBaseline = yield* checkPendingMatchesBaseline(
              scan.context,
              pending,
            );
            if (pendingMatchesBaseline) {
              receipt = pending;
              receiptSource = "rolling-back-complete";
            } else if (input.receiptPath) {
              return yield* new SafeDeployError({
                message: `An interrupted rollback is already in progress for ${input.target.name}/${input.stage}. Run \`deploy:rollback ${input.target.name} --stage ${input.stage}\` (without --receipt) to resolve it first.`,
              });
            } else {
              receipt = pending;
              receiptSource = "rolling-back";
            }
          } else if (input.receiptPath) {
            receipt = loadLegacyReceipt(input.target.name, input.stage, input.receiptPath);
            receiptSource = "file";
          } else {
            const confirmed = yield* receipts.load;
            const pendingMatchesBaseline = pending
              ? yield* checkPendingMatchesBaseline(scan.context, pending)
              : true;
            const pendingChangedLive = pending !== undefined && !pendingMatchesBaseline;
            const selected = selectRollbackReceipt({
              pending,
              confirmed,
              pendingChangedLive,
              pendingRollbackComplete: false,
            });
            if (selected) {
              receipt = selected.receipt;
              receiptSource = selected.source;
            } else {
              receipt = loadLegacyReceipt(input.target.name, input.stage);
              receiptSource = "file";
            }
          }

          const rollbackChecks = Effect.gen(function* () {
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
            return checks;
          });

          // Finalize an interrupted file-based rollback whose traffic shift already succeeded
          // without modifying shared confirmed or unrelated pending receipts.
          if (receiptSource === "file-recovery-complete") {
            if (input.dryRun) {
              printLine(
                `Dry-run rollback for ${input.target.name}/${input.stage}: an interrupted file-based rollback already restored live traffic to its target allocation and needs verification and recovery marker cleanup.`,
              );
              return;
            }
            const checks = yield* rollbackChecks;
            if (!(yield* verifyRollback(checks))) return;
            if (lease) {
              const leaseCheck = yield* lease.checkHeld();
              if (!leaseCheck.held) {
                return yield* new SafeDeployError({ message: leaseCheck.detail });
              }
            }
            yield* receipts.clearFileRecovery();
            printLine(
              `Finalized previously interrupted file-based rollback for ${input.target.name}/${input.stage} (preserved shared confirmed and pending receipts).`,
            );
            return;
          }

          // Finalize an interrupted rollback whose traffic shift already succeeded before touching
          // any older confirmed receipt (prevents accidentally walking back two releases).
          if (receiptSource === "rolling-back-complete") {
            if (input.dryRun) {
              printLine(
                `Dry-run rollback for ${input.target.name}/${input.stage}: an interrupted rollback already restored live traffic to its target allocation and needs verification and state finalization (no older release will be rolled back).`,
              );
              return;
            }
            const checks = yield* rollbackChecks;
            if (!(yield* verifyRollback(checks))) return;
            if (lease) {
              const leaseCheck = yield* lease.checkHeld();
              if (!leaseCheck.held) {
                return yield* new SafeDeployError({ message: leaseCheck.detail });
              }
            }
            const { ambiguousShift: _ambiguous, ...receiptBase } = receipt;
            const finalized: ApplyReceipt = {
              ...receiptBase,
              status: "rolled-back",
              rolledBack: true,
            };
            yield* receipts.save(finalized);
            yield* receipts.clearPending();
            saveLocalReceipt(finalized);
            printLine(
              `Finalized previously interrupted rollback for ${input.target.name}/${input.stage} (live traffic already matches its target allocation; refused to roll back an older release).`,
            );
            return;
          }

          const fqnByLogicalId = new Map<string, string>();
          for (const resource of scan.resources) {
            if (resource.resourceType === "Cloudflare.Worker") {
              fqnByLogicalId.set(resource.logicalId, resource.fqn);
            }
          }

          // Current Alchemy state may belong to a later apply. Only the receipt can establish ownership.
          const liveDeployments = new Map<string, ActiveWorkerDeployment | null>();
          const liveDeploymentIds = new Map<string, string | null>();
          for (const worker of receipt.workers) {
            const lookup = yield* fetchWorkerDeployment(
              scan.context,
              worker.accountId,
              worker.scriptName,
            );
            liveDeployments.set(worker.logicalId, lookup.ok ? lookup.deployment : null);
            liveDeploymentIds.set(
              worker.logicalId,
              lookup.ok ? (lookup.deployments[0]?.id ?? null) : null,
            );
          }

          const rollbackPlan = planWorkerRollbacks({
            receipt,
            expectedTarget: input.target.name,
            expectedStackName: scan.stack.name,
            expectedStage: input.stage,
            liveDeploymentsByLogicalId: liveDeployments,
            liveDeploymentIdsByLogicalId: liveDeploymentIds,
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

          const checks = yield* rollbackChecks;

          if (lease) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              return yield* new SafeDeployError({ message: leaseCheck.detail });
            }
          }

          const recoveryKind =
            receiptSource === "file" || receiptSource === "file-recovery" ? "file" : "pending";

          yield* applyWorkerRollbacks({
            context: scan.context,
            stack: scan.stack,
            fqnByLogicalId,
            workers: rollbackPlan.workers,
            reason: `Rollback ${input.target.name}/${input.stage} from ${receipt.commitSha.slice(0, 10)}`,
            force: input.force,
            lease,
            recoveryMarker: { kind: recoveryKind, receipt },
          });

          if (!(yield* verifyRollback(checks))) return;
          if (lease) {
            const leaseCheck = yield* lease.checkHeld();
            if (!leaseCheck.held) {
              return yield* new SafeDeployError({ message: leaseCheck.detail });
            }
          }

          const rolledBackReceipt: ApplyReceipt = {
            ...receipt,
            status: "rolled-back",
            rolledBack: true,
          };
          // File-based rollbacks clear only their dedicated recovery marker so they never overwrite
          // shared confirmed receipts or unrelated pending state; shared-state rollbacks record
          // `rolled-back` in confirmed state before clearing pending.
          if (recoveryKind === "file") {
            yield* receipts.clearFileRecovery();
          } else {
            yield* receipts.save(rolledBackReceipt);
            yield* receipts.clearPending();
            saveLocalReceipt(rolledBackReceipt);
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
            breakLease: input.breakLease,
          },
          (lease) => execute(lease),
        );
      }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
    ),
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
    assignEnv(previewEnvironment(args.stage, REPO_ROOT));
    if (args.mode === "deploy" || args.mode === "preview") {
      const requirePolicySigningKey =
        args.mode === "preview" || args.target?.name === "policy" || args.target?.name === "relay";
      yield* preparePreviewStageSecrets({
        stage: args.stage,
        requirePolicySigningKey,
      });
    }
  }

  const validatedProdHeadSha =
    args.mode === "deploy" && args.stage === "prod" && !args.dryRun && !args.skipGitCheck
      ? verifyProdGitState()
      : undefined;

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
      breakLease: args.breakLease,
      skipSmoke: args.skipSmoke,
      urlOverride: args.urlOverride,
    });
    return;
  }

  if (args.mode === "preview") {
    // Pack the sandbox tarball BEFORE acquiring the D1 preview lease so a synchronous local build
    // cannot block the Effect event loop or eat into the lease heartbeat budget.
    if (!args.skipBuild) {
      packSandboxTarballIfNeeded(args.force);
    }
    const runPreviewSequence = Effect.fnUntraced(function* (
      lease: ActiveMutationLease | undefined,
    ) {
      for (const targetName of PREVIEW_DEPLOY_ORDER) {
        const target = resolveStackTarget(targetName)!;
        printLine(`\n=== Preview deploy: ${target.name} (${args.stage}) ===`);
        const ok = yield* deploySingleStack({
          target,
          stage: args.stage,
          dryRun: args.dryRun,
          force: args.force,
          breakLease: args.breakLease,
          detectDrift: args.detectDrift,
          skipSmoke: args.skipSmoke,
          skipBuild: true,
          autoRollback: args.autoRollback,
          watchSeconds: args.watchSeconds,
          intervalSeconds: args.intervalSeconds,
          urlOverride: undefined,
          allow: args.allow,
          forbidWriteTypes: args.forbidWriteTypes,
          previewDryRun: args.dryRun,
          existingLease: lease,
        });
        if (!ok) return;
      }
    });
    if (args.dryRun) {
      yield* runPreviewSequence(undefined);
      return;
    }
    const policyTarget = resolveStackTarget("policy")!;
    yield* withWorkingDir(
      NodePath.join(REPO_ROOT, policyTarget.packageDir),
      withMutationLease(
        {
          stackName: policyTarget.stackName,
          stage: args.stage,
          entrypoint: NodePath.join(REPO_ROOT, policyTarget.entrypoint),
          commitSha: readGitHeadSha(),
          breakLease: args.breakLease,
        },
        (lease) => runPreviewSequence(lease),
      ).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
    );
    return;
  }

  if (args.mode === "preview-destroy") {
    const runDestroySequence = Effect.fnUntraced(function* (
      lease: ActiveMutationLease | undefined,
    ) {
      for (const targetName of PREVIEW_DESTROY_ORDER) {
        const target = resolveStackTarget(targetName)!;
        printLine(`\n=== Preview destroy: ${target.name} (${args.stage}) ===`);
        yield* destroyPreviewStack({
          target,
          stage: args.stage,
          dryRun: args.dryRun,
          breakLease: args.breakLease,
          existingLease: lease,
        });
      }
    });
    if (args.dryRun) {
      yield* runDestroySequence(undefined);
      return;
    }
    const policyTarget = resolveStackTarget("policy")!;
    yield* withWorkingDir(
      NodePath.join(REPO_ROOT, policyTarget.packageDir),
      withMutationLease(
        {
          stackName: policyTarget.stackName,
          stage: args.stage,
          entrypoint: NodePath.join(REPO_ROOT, policyTarget.entrypoint),
          commitSha: readGitHeadSha(),
          breakLease: args.breakLease,
        },
        (lease) => runDestroySequence(lease),
      ).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
    );
    return;
  }

  yield* deploySingleStack({
    target: args.target!,
    stage: args.stage,
    dryRun: args.dryRun,
    force: args.force,
    breakLease: args.breakLease,
    detectDrift: args.detectDrift,
    skipGitCheck: args.skipGitCheck,
    expectedProdHeadSha: validatedProdHeadSha,
    skipSmoke: args.skipSmoke,
    skipBuild: args.skipBuild,
    autoRollback: args.autoRollback,
    watchSeconds: args.watchSeconds,
    intervalSeconds: args.intervalSeconds,
    urlOverride: args.urlOverride,
    allow: args.allow,
    forbidWriteTypes: args.forbidWriteTypes,
  });
});

// Interrupt the root Effect fiber on SIGINT/SIGTERM so Effect.ensuring stops the heartbeat and
// releases the D1 mutation lease on Ctrl-C or CI cancellation instead of leaving a stale lock.
// Only a second explicit SIGINT force-exits; a trailing SIGTERM (e.g. from CI runner cancellation
// right after SIGINT) lets the graceful lease-release cleanup finish.
const rootFiber = Effect.runFork(run);
let interrupting = false;
let sigintCount = 0;
const onSignal = (signal: NodeJS.Signals) => {
  if (signal === "SIGINT") {
    sigintCount += 1;
    if (sigintCount >= 2) {
      process.exit(130);
    }
  }
  if (interrupting) {
    return;
  }
  interrupting = true;
  printError(`Received ${signal}; interrupting cleanly and releasing mutation lease...`);
  void Effect.runPromise(Fiber.interrupt(rootFiber));
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

void Effect.runPromise(Fiber.await(rootFiber)).then((exit) => {
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  if (Exit.isFailure(exit)) {
    const squashed = exit.cause;
    if (!interrupting) {
      printError(String(squashed));
    }
    process.exitCode = interrupting ? 130 : 1;
  }
});
