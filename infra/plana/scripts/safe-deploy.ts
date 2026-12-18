#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone operational deploy script.
// Plans an Alchemy stack natively via Alchemist, blocks unapproved destructive operations
// (delete, orphaned, replace, sub-delete, unbind), and applies the exact verified plan snapshot.
import * as NodePath from "node:path";
import * as Alchemist from "alchemy/Alchemist";
import * as Effect from "effect/Effect";

import { classifyPlan, formatPlanViolations } from "../src/planPolicy.ts";

interface CliArgs {
  readonly entrypoint: string;
  readonly stage: string;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly allow: ReadonlyArray<string>;
}

const parseArgs = (argv: ReadonlyArray<string>): CliArgs => {
  let entrypoint = Alchemist.DEFAULT_ENTRYPOINT;
  let stage: string | undefined;
  let dryRun = false;
  let force = false;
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
    } else if (token === "--allow") {
      const value = argv[++index];
      if (value)
        allow.push(
          ...value
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean),
        );
    } else if (token.startsWith("--allow=")) {
      allow.push(
        ...token
          .slice("--allow=".length)
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      );
    } else if (!token.startsWith("-")) {
      entrypoint = token;
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  if (!stage?.trim()) {
    throw new Error(
      "Usage: node scripts/safe-deploy.ts [entrypoint] --stage <stage> [--dry-run] [--force] [--allow <kind:target>]",
    );
  }

  return {
    entrypoint: NodePath.resolve(process.cwd(), entrypoint),
    stage: stage.trim(),
    dryRun,
    force,
    allow,
  };
};

const printSummary = (snapshot: Alchemist.StackPlan, stage: string) => {
  const { summary } = snapshot;
  const parts: Array<string> = [];
  if (summary.create > 0) parts.push(`${summary.create} to create`);
  if (summary.update > 0) parts.push(`${summary.update} to update`);
  if (summary.replace > 0) parts.push(`${summary.replace} to replace`);
  if (summary.delete > 0) parts.push(`${summary.delete} to delete`);
  if (summary.orphaned > 0) parts.push(`${summary.orphaned} orphaned`);
  console.log(`Plan (${stage}): ${parts.length > 0 ? parts.join(", ") : "no changes"}`);
  for (const item of Object.values(snapshot.native.resources)) {
    console.log(`  [${item.resource.FQN}] ${item.action}`);
    for (const binding of item.bindings) {
      if (binding.action !== "noop") {
        console.log(
          `  [${item.resource.FQN}/${binding.sid}] ${binding.action === "delete" ? "unbind" : binding.action}`,
        );
      }
    }
  }
  for (const deletion of Object.values(snapshot.native.deletions)) {
    if (!deletion) continue;
    console.log(`  [${deletion.resource.FQN}] ${deletion.action}`);
  }
};

const printClassification = (
  classification: ReturnType<typeof classifyPlan>,
  dryRun: boolean,
): boolean => {
  if (classification.allowlisted.length > 0) {
    console.log("Allowlisted destructive changes:");
    for (const entry of classification.allowlisted) {
      console.log(`  - [${entry.kind}] ${entry.detail}`);
    }
  }
  if (!classification.allowed) {
    console.error(formatPlanViolations(classification.violations));
    process.exitCode = 1;
    return false;
  }
  if (dryRun) {
    console.log("Plan policy check passed (dry-run; nothing applied).");
    return false;
  }
  return true;
};

const printOutputs = (outputs: unknown) => {
  if (outputs !== undefined) {
    console.log(JSON.stringify(outputs, null, 2));
  }
};

const run = Effect.gen(function* () {
  const args = parseArgs(process.argv.slice(2));
  const stack = yield* Alchemist.importStack(args.entrypoint);
  const snapshot = yield* Alchemist.plan({
    stack,
    stage: args.stage,
    operation: "deploy",
    force: args.force,
    stateAccess: args.dryRun ? "read-only" : "read-write",
    updateStateStore: !args.dryRun,
  });

  printSummary(snapshot, args.stage);

  const shouldApply = printClassification(classifyPlan(snapshot.native, args.allow), args.dryRun);
  if (!shouldApply) return;

  printOutputs(yield* Alchemist.apply(snapshot));
}).pipe(Effect.provide(Alchemist.layer()), Effect.scoped);

await Effect.runPromise(run);
