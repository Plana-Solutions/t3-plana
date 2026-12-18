import { assert, it } from "@effect/vitest";

import { classifyPlan, formatPlanViolations } from "./planPolicy.ts";

const makeResource = (fqn: string, type = "Cloudflare.Worker") => ({
  FQN: fqn,
  LogicalId: fqn,
  Type: type,
});

// Construct minimal plan nodes matching the fields classifyPlan inspects.
const planInput = (input: {
  resources?: Record<string, unknown>;
  deletions?: Record<string, unknown>;
}) =>
  ({
    resources: input.resources ?? {},
    deletions: input.deletions ?? {},
  }) as Parameters<typeof classifyPlan>[0];

it("allows creates, updates, adoptions, and noops without an allowlist", () => {
  const result = classifyPlan(
    planInput({
      resources: {
        PlanaPolicyApi: {
          action: "update",
          resource: makeResource("PlanaPolicyApi"),
          bindings: [
            { sid: "PlanaAuthDb", action: "noop" },
            { sid: "PlanaSandboxReleases", action: "create" },
          ],
        },
        PlanaAiGatewayAzureOpenAiKey: {
          action: "create",
          resource: makeResource("PlanaAiGatewayAzureOpenAiKey", "Cloudflare.AI.ProviderKey"),
          bindings: [],
        },
        PlanaAuthDb: {
          action: "noop",
          resource: makeResource("PlanaAuthDb", "Cloudflare.D1Database"),
          bindings: [],
        },
      },
    }),
  );

  assert.isTrue(result.allowed);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.allowlisted, []);
});

it("blocks deletions, orphans, replacements, nested sub-deletes, and binding removals", () => {
  const result = classifyPlan(
    planInput({
      resources: {
        PlanaSandboxImage: {
          action: "replace",
          resource: makeResource("PlanaSandboxImage", "Daytona.Image"),
          bindings: [],
        },
        PlanaPolicyApi: {
          action: "update",
          resource: makeResource("PlanaPolicyApi"),
          deletes: [{ name: "OldDurableObject", type: "DurableObject" }],
          bindings: [{ sid: "PlanaAiGateway", action: "delete" }],
        },
      },
      deletions: {
        OldBucket: {
          action: "delete",
          resource: makeResource("OldBucket", "Cloudflare.R2.Bucket"),
          bindings: [],
        },
        RetainedBucket: {
          action: "orphaned",
          resource: makeResource("RetainedBucket", "Cloudflare.R2.Bucket"),
          bindings: [],
        },
      },
    }),
  );

  assert.isFalse(result.allowed);
  assert.deepEqual(
    result.violations.map((entry) => `${entry.kind}:${entry.target}`),
    [
      "delete:OldBucket",
      "orphaned:RetainedBucket",
      "replace:PlanaSandboxImage",
      "sub-delete:PlanaPolicyApi/OldDurableObject",
      "unbind:PlanaPolicyApi/PlanaAiGateway",
    ],
  );
  assert.include(formatPlanViolations(result.violations), "--allow replace:PlanaSandboxImage");
});

it("permits only exact allowlisted destructive changes and keeps others blocked", () => {
  const plan = planInput({
    resources: {
      PlanaSandboxImage: {
        action: "replace",
        resource: makeResource("PlanaSandboxImage", "Daytona.Image"),
        bindings: [],
      },
      SandboxWake: {
        action: "update",
        resource: makeResource("SandboxWake"),
        bindings: [],
      },
    },
  });

  const allowed = classifyPlan(plan, ["replace:PlanaSandboxImage"]);
  assert.isTrue(allowed.allowed);
  assert.deepEqual(allowed.violations, []);
  assert.equal(allowed.allowlisted.length, 1);

  const wrongKind = classifyPlan(plan, ["delete:PlanaSandboxImage"]);
  assert.isFalse(wrongKind.allowed);
  assert.deepEqual(
    wrongKind.violations.map((entry) => `${entry.kind}:${entry.target}`),
    ["replace:PlanaSandboxImage"],
  );

  // Unqualified resource names and unknown action kinds must be rejected rather than broadening approval.
  assert.throws(() => classifyPlan(plan, ["PlanaSandboxImage"]), /qualified '<kind>:<target>'/);
  assert.throws(
    () => classifyPlan(plan, ["nuke:PlanaSandboxImage"]),
    /qualified '<kind>:<target>'/,
  );
});

it("blocks forbidden resource type mutations unbypassably while allowing noops", () => {
  const noopSecretPlan = planInput({
    resources: {
      CompanySettings1: {
        action: "noop",
        resource: makeResource("CompanySettings1", "Infisical.Secret"),
        bindings: [],
      },
      PlanaPolicyApi: {
        action: "update",
        resource: makeResource("PlanaPolicyApi", "Cloudflare.Worker"),
        bindings: [],
      },
    },
  });
  assert.isTrue(
    classifyPlan(noopSecretPlan, [], { forbidWriteTypes: ["Infisical.Secret"] }).allowed,
  );

  const mutateSecretPlan = planInput({
    resources: {
      CompanySettings1: {
        action: "create",
        resource: makeResource("CompanySettings1", "Infisical.Secret"),
        bindings: [],
      },
    },
  });
  const blocked = classifyPlan(mutateSecretPlan, [], { forbidWriteTypes: ["Infisical.Secret"] });
  assert.isFalse(blocked.allowed);
  assert.equal(blocked.violations[0]?.kind, "forbidden-write");
  assert.include(formatPlanViolations(blocked.violations), "deploy locally with operator write");
});

it("unbypassably blocks Worker replace restarts that collide with a generation awaiting cleanup", () => {
  const collidingRestart = planInput({
    resources: {
      PlanaPolicyApi: {
        action: "replace",
        restart: true,
        props: { name: "plana-policy-a" },
        state: {
          status: "replaced",
          attr: { accountId: "cf-1", workerName: "plana-policy-b" },
          old: {
            status: "created",
            attr: { accountId: "cf-1", workerName: "plana-policy-a" },
          },
        },
        resource: makeResource("PlanaPolicyApi", "Cloudflare.Worker"),
        bindings: [],
      },
    },
  });

  // Even explicit --allow replace:PlanaPolicyApi must NOT bypass unsafe-replace-restart.
  const blocked = classifyPlan(collidingRestart, ["replace:PlanaPolicyApi"]);
  assert.isFalse(blocked.allowed);
  assert.deepEqual(
    blocked.violations.map((entry) => `${entry.kind}:${entry.target}`),
    ["unsafe-replace-restart:PlanaPolicyApi"],
  );
  assert.include(formatPlanViolations(blocked.violations), "finish pending replacement cleanup");

  // Restarting to a distinct third Worker name C is allowed once explicitly allowlisted.
  const freshRestart = planInput({
    resources: {
      PlanaPolicyApi: {
        action: "replace",
        restart: true,
        props: { name: "plana-policy-c" },
        state: {
          status: "replaced",
          attr: { accountId: "cf-1", workerName: "plana-policy-b" },
          old: {
            status: "created",
            attr: { accountId: "cf-1", workerName: "plana-policy-a" },
          },
        },
        resource: makeResource("PlanaPolicyApi", "Cloudflare.Worker"),
        bindings: [],
      },
    },
  });
  assert.isTrue(classifyPlan(freshRestart, ["replace:PlanaPolicyApi"]).allowed);

  // Deep (>16) replacement chains must still catch collisions with the oldest generation.
  let deepState: Record<string, unknown> = {
    status: "created",
    attr: { accountId: "cf-1", workerName: "plana-policy-gen-0" },
  };
  for (let gen = 1; gen <= 18; gen++) {
    deepState = {
      status: "replaced",
      attr: { accountId: "cf-1", workerName: `plana-policy-gen-${gen}` },
      old: deepState,
    };
  }
  const deepCollision = classifyPlan(
    planInput({
      resources: {
        PlanaPolicyApi: {
          action: "replace",
          restart: true,
          props: { name: "plana-policy-gen-0" },
          state: deepState,
          resource: makeResource("PlanaPolicyApi", "Cloudflare.Worker"),
          bindings: [],
        },
      },
    }),
    ["replace:PlanaPolicyApi"],
  );
  assert.isFalse(deepCollision.allowed);
  assert.equal(deepCollision.violations[0]?.kind, "unsafe-replace-restart");

  // Forward updates carrying `replaced` state still delete old generations during GC and must
  // require `--allow replace:<FQN>` alongside any nested sub-delete approvals.
  const replacedUpdate = planInput({
    resources: {
      PlanaPolicyApi: {
        action: "update",
        state: {
          status: "replaced",
          attr: { accountId: "cf-1", workerName: "plana-policy-b" },
          old: { status: "created", attr: { accountId: "cf-1", workerName: "plana-policy-a" } },
        },
        deletes: [{ name: "OldDo", type: "DurableObject" }],
        resource: makeResource("PlanaPolicyApi", "Cloudflare.Worker"),
        bindings: [],
      },
    },
  });
  const unapprovedUpdate = classifyPlan(replacedUpdate);
  assert.isFalse(unapprovedUpdate.allowed);
  assert.deepEqual(
    unapprovedUpdate.violations.map((entry) => `${entry.kind}:${entry.target}`),
    ["replace:PlanaPolicyApi", "sub-delete:PlanaPolicyApi/OldDo"],
  );
  assert.isTrue(
    classifyPlan(replacedUpdate, ["replace:PlanaPolicyApi", "sub-delete:PlanaPolicyApi/OldDo"])
      .allowed,
  );
});
