import type * as Plan from "alchemy/Plan";

export type DestructiveActionKind = "delete" | "orphaned" | "replace" | "sub-delete" | "unbind";

export interface PlanViolation {
  readonly kind: DestructiveActionKind;
  readonly target: string;
  readonly detail: string;
}

export interface PlanClassification {
  readonly allowed: boolean;
  readonly violations: ReadonlyArray<PlanViolation>;
  readonly allowlisted: ReadonlyArray<PlanViolation>;
}

type PlanShape = Pick<Plan.Plan, "resources" | "deletions">;

const isAllowlisted = (violation: PlanViolation, allow: ReadonlySet<string>): boolean =>
  allow.has(`${violation.kind}:${violation.target}`) || allow.has(violation.target);

/**
 * Classifies an Alchemy native plan before apply.
 * Creates, updates, adoptions and noops pass automatically; deletions, orphans,
 * replacements, nested sub-deletes and binding removals fail unless explicitly allowlisted.
 */
export const classifyPlan = (
  plan: PlanShape,
  allowEntries: ReadonlyArray<string> = [],
): PlanClassification => {
  const allow = new Set(allowEntries.map((entry) => entry.trim()).filter(Boolean));
  const destructive: Array<PlanViolation> = [];

  for (const deletion of Object.values(plan.deletions)) {
    if (!deletion) continue;
    destructive.push({
      kind: deletion.action,
      target: deletion.resource.FQN,
      detail: `${deletion.action} ${deletion.resource.Type} (${deletion.resource.FQN})`,
    });
  }

  for (const node of Object.values(plan.resources)) {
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

  const violations: Array<PlanViolation> = [];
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
    `Refusing unattended deploy: plan contains ${violations.length} unapproved destructive change(s):`,
    ...violations.map(
      (violation) =>
        `  - [${violation.kind}] ${violation.detail} (allow with --allow ${violation.kind}:${violation.target})`,
    ),
  ].join("\n");
