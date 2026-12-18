import { assert, it } from "@effect/vitest";

import {
  activeWorkerVersionId,
  assertPreviewStage,
  assertProdGitState,
  buildSmokeChecks,
  decodeApplyReceipt,
  encodeApplyReceipt,
  extractPlannedWorkers,
  isEphemeralPreviewStage,
  PREVIEW_DEPLOY_ORDER,
  PREVIEW_DESTROY_ORDER,
  resolveStackTarget,
  verifySmokeBody,
} from "./deployDriver.ts";

it("resolves stack targets by short name, alias, or entrypoint path", () => {
  assert.equal(resolveStackTarget("policy")?.entrypoint, "infra/plana/alchemy.run.ts");
  assert.equal(resolveStackTarget("plana-policy")?.name, "policy");
  assert.equal(resolveStackTarget("alchemy.run.ts")?.name, "policy");
  assert.equal(resolveStackTarget("sandbox-wake")?.entrypoint, "infra/plana/sandboxWake.run.ts");
  assert.deepEqual(resolveStackTarget("sandbox-wake")?.defaultAllow, ["replace:PlanaSandboxImage"]);
  assert.equal(resolveStackTarget("bedrock")?.entrypoint, "infra/plana/aiBedrock.run.ts");
  assert.equal(resolveStackTarget("executor")?.entrypoint, "infra/executor/alchemy.run.ts");
  assert.equal(resolveStackTarget("relay")?.entrypoint, "infra/relay/alchemy.run.ts");
  assert.isUndefined(resolveStackTarget("unknown-stack"));
});

it("enforces ephemeral preview stage naming aligned with upstream relay sweepers", () => {
  assert.isTrue(isEphemeralPreviewStage("pr-66"));
  assert.isTrue(isEphemeralPreviewStage("pr-1"));
  assert.isTrue(isEphemeralPreviewStage("dev_minoo"));
  assert.isFalse(isEphemeralPreviewStage("prod"));
  assert.isFalse(isEphemeralPreviewStage("staging"));
  assert.isFalse(isEphemeralPreviewStage("dev"));
  assert.isFalse(isEphemeralPreviewStage("pr-0"));
  assert.throws(() => assertPreviewStage("prod"));
  assert.throws(() => assertPreviewStage("dev"));
  assert.deepEqual(PREVIEW_DESTROY_ORDER, [...PREVIEW_DEPLOY_ORDER].toReversed());
});

it("enforces clean origin/main tip for prod deploys", () => {
  const sha = "13cffd20ba000000000000000000000000000000";
  assert.doesNotThrow(() =>
    assertProdGitState({ branch: "main", headSha: sha, originMainSha: sha, dirty: false }),
  );
  assert.throws(
    () => assertProdGitState({ branch: "main", headSha: sha, originMainSha: sha, dirty: true }),
    /uncommitted changes/,
  );
  assert.throws(
    () =>
      assertProdGitState({
        branch: "feat/plana-fork-restored",
        headSha: sha,
        originMainSha: sha,
        dirty: false,
      }),
    /expected 'main'/,
  );
  assert.throws(
    () =>
      assertProdGitState({
        branch: "main",
        headSha: sha,
        originMainSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        dirty: false,
      }),
    /does not match origin\/main/,
  );
});

it("builds stack-specific smoke checks and validates response payloads", () => {
  assert.deepEqual(buildSmokeChecks({ target: "policy", stage: "prod", outputs: {} }), [
    {
      label: "Plana Policy /health",
      url: "https://policy.planasolutions.ai/health",
      expect: "health-ok",
    },
    {
      label: "Plana Policy JWKS",
      url: "https://dashboard.planasolutions.ai/api/plana-auth/jwks",
      expect: "jwks-keys",
    },
  ]);

  assert.deepEqual(
    buildSmokeChecks({
      target: "policy",
      stage: "pr-66",
      outputs: { url: "https://plana-policy-api-pr-66.workers.dev/" },
    }),
    [
      {
        label: "Plana Policy /health",
        url: "https://plana-policy-api-pr-66.workers.dev/health",
        expect: "health-ok",
      },
      {
        label: "Plana Policy JWKS",
        url: "https://plana-policy-api-pr-66.workers.dev/api/plana-auth/jwks",
        expect: "jwks-keys",
      },
    ],
  );

  assert.deepEqual(buildSmokeChecks({ target: "relay", stage: "prod", outputs: {} }), [
    {
      label: "T3 Code Relay /health",
      url: "https://relay.planasolutions.ai/health",
      expect: "health-ok",
    },
  ]);

  assert.deepEqual(buildSmokeChecks({ target: "executor", stage: "prod", outputs: {} }), [
    {
      label: "Plana Executor OAuth metadata",
      url: "https://executor-next.planasolutions.ai/oauth/client-metadata.json",
      expect: "json-object",
    },
  ]);

  assert.deepEqual(buildSmokeChecks({ target: "sandbox-wake", stage: "prod", outputs: {} }), []);

  assert.isTrue(verifySmokeBody("health-ok", '{"ok":true}'));
  assert.isFalse(verifySmokeBody("health-ok", '{"status":"down"}'));
  assert.isTrue(verifySmokeBody("jwks-keys", '{"keys":[{"kty":"OKP"}]}'));
  assert.isFalse(verifySmokeBody("jwks-keys", '{"keys":[]}'));
  assert.isTrue(verifySmokeBody("json-object", '{"client_id":"abc"}'));
  assert.isFalse(verifySmokeBody("json-object", "[]"));
});

it("extracts planned Cloudflare Workers, selects primary active version, and round-trips receipts", () => {
  const workers = extractPlannedWorkers({
    resources: {
      PlanaPolicyApi: {
        action: "update",
        resource: { FQN: "PlanaPolicyApi", LogicalId: "PlanaPolicyApi", Type: "Cloudflare.Worker" },
        state: {
          attr: { workerName: "plana-policy-api-dev", accountId: "cf-acct-1" },
        },
        bindings: [],
      },
      PlanaAuthDb: {
        action: "noop",
        resource: { FQN: "PlanaAuthDb", LogicalId: "PlanaAuthDb", Type: "Cloudflare.D1Database" },
        state: { attr: { databaseId: "db-1" } },
        bindings: [],
      },
    },
  } as unknown as Parameters<typeof extractPlannedWorkers>[0]);

  assert.deepEqual(workers, [
    { logicalId: "PlanaPolicyApi", scriptName: "plana-policy-api-dev", accountId: "cf-acct-1" },
  ]);

  assert.equal(
    activeWorkerVersionId([
      {
        versions: [
          { versionId: "ver-canary", percentage: 10 },
          { versionId: "ver-main", percentage: 90 },
        ],
      },
    ]),
    "ver-main",
  );
  assert.isNull(activeWorkerVersionId([]));

  const receipt = {
    target: "policy",
    stackName: "PlanaPolicy",
    stage: "dev",
    commitSha: "13cffd20ba",
    appliedAt: "2026-12-18T17:00:00.000Z",
    workers: [
      {
        logicalId: "PlanaPolicyApi",
        scriptName: "plana-policy-api-dev",
        accountId: "cf-acct-1",
        previousVersionId: "ver-prev",
        deployedVersionId: "ver-next",
      },
    ],
  };
  assert.deepEqual(decodeApplyReceipt(encodeApplyReceipt(receipt)), receipt);
});
