import type * as Plan from "alchemy/Plan";

const DESTRUCTIVE_ACTION_KINDS = ["delete", "orphaned", "replace", "sub-delete", "unbind"] as const;
export type DestructiveActionKind = (typeof DESTRUCTIVE_ACTION_KINDS)[number];
export type PlanViolationKind = DestructiveActionKind | "forbidden-write";

const QUALIFIED_ALLOW_PATTERN = new RegExp(`^(?:${DESTRUCTIVE_ACTION_KINDS.join("|")}):\\S+$`, "u");

export interface PlanViolation {
  readonly kind: PlanViolationKind;
  readonly target: string;
  readonly detail: string;
}

export interface PlanClassification {
  readonly allowed: boolean;
  readonly violations: ReadonlyArray<PlanViolation>;
  readonly allowlisted: ReadonlyArray<PlanViolation>;
}

type PlanShape = Pick<Plan.Plan, "resources" | "deletions">;

const parseAllowlist = (allowEntries: ReadonlyArray<string>): ReadonlySet<string> => {
  const allow = new Set<string>();
  for (const raw of allowEntries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!QUALIFIED_ALLOW_PATTERN.test(trimmed)) {
      throw new Error(
        `Invalid --allow entry '${trimmed}'. Must use qualified '<kind>:<target>' syntax where <kind> is one of ${DESTRUCTIVE_ACTION_KINDS.join(", ")}.`,
      );
    }
    allow.add(trimmed);
  }
  return allow;
};

const isAllowlisted = (violation: PlanViolation, allow: ReadonlySet<string>): boolean =>
  allow.has(`${violation.kind}:${violation.target}`);

/**
 * Classifies an Alchemy native plan before apply.
 * Creates, updates, adoptions and noops pass automatically; deletions, orphans,
 * replacements, nested sub-deletes and binding removals fail unless explicitly allowlisted
 * using exact `<kind>:<target>` approvals.
 */
export const classifyPlan = (
  plan: PlanShape,
  allowEntries: ReadonlyArray<string> = [],
  options?: { readonly forbidWriteTypes?: ReadonlyArray<string> | undefined },
): PlanClassification => {
  const allow = parseAllowlist(allowEntries);
  const forbiddenTypes = new Set(
    (options?.forbidWriteTypes ?? []).map((type) => type.trim()).filter(Boolean),
  );
  const destructive: Array<PlanViolation> = [];
  const forbidden: Array<PlanViolation> = [];

  for (const deletion of Object.values(plan.deletions)) {
    if (!deletion) continue;
    if (forbiddenTypes.has(deletion.resource.Type)) {
      forbidden.push({
        kind: "forbidden-write",
        target: deletion.resource.FQN,
        detail: `${deletion.action} ${deletion.resource.Type} (${deletion.resource.FQN}) is blocked because this runner lacks write permissions for ${deletion.resource.Type}`,
      });
    }
    destructive.push({
      kind: deletion.action,
      target: deletion.resource.FQN,
      detail: `${deletion.action} ${deletion.resource.Type} (${deletion.resource.FQN})`,
    });
  }

  for (const node of Object.values(plan.resources)) {
    if (node.action !== "noop" && forbiddenTypes.has(node.resource.Type)) {
      forbidden.push({
        kind: "forbidden-write",
        target: node.resource.FQN,
        detail: `${node.action} ${node.resource.Type} (${node.resource.FQN}) is blocked because this runner lacks write permissions for ${node.resource.Type}`,
      });
    }
    if (node.action === "replace") {
      destructive.push({
        kind: "replace",
        target: node.resource.FQN,
        detail: `replace ${node.resource.Type} (${node.resource.FQN})`,
      });
    } else if ((node.action === "update" || node.action === "adopted") && node.deletes?.length) {
      for (const deleted of node.deletes) {
        const target = `${node.resource.FQN}/${deleted.name}`;
        destructive.push({
          kind: "sub-delete",
          target,
          detail: `delete nested ${deleted.type} '${deleted.name}' inside ${node.resource.FQN}`,
        });
      }
    }

    for (const binding of node.bindings) {
      if (binding.action === "delete") {
        const target = `${node.resource.FQN}/${binding.sid}`;
        destructive.push({
          kind: "unbind",
          target,
          detail: `unbind ${binding.sid} from ${node.resource.FQN}`,
        });
      }
    }
  }

  destructive.sort((left, right) =>
    `${left.kind}:${left.target}`.localeCompare(`${right.kind}:${right.target}`),
  );

  const violations: Array<PlanViolation> = [...forbidden].toSorted((left, right) =>
    `${left.kind}:${left.target}`.localeCompare(`${right.kind}:${right.target}`),
  );
  const allowlisted: Array<PlanViolation> = [];
  for (const entry of destructive) {
    if (isAllowlisted(entry, allow)) {
      allowlisted.push(entry);
    } else {
      violations.push(entry);
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
    allowlisted,
  };
};

export const formatPlanViolations = (violations: ReadonlyArray<PlanViolation>): string =>
  [
    `Refusing unattended deploy: plan contains ${violations.length} blocked change(s):`,
    ...violations.map((violation) =>
      violation.kind === "forbidden-write"
        ? `  - [${violation.kind}] ${violation.detail} (deploy locally with operator write credentials first)`
        : `  - [${violation.kind}] ${violation.detail} (allow with --allow ${violation.kind}:${violation.target})`,
    ),
  ].join("\n");
