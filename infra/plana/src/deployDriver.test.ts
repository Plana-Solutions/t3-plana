import * as CloudflareCredentials from "@distilled.cloud/cloudflare/Credentials";
import * as CloudflareRetry from "@distilled.cloud/cloudflare/Retry";
import * as CloudflareWorkers from "@distilled.cloud/cloudflare/workers";
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import type { StateService } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";

import {
  activeWorkerVersionId,
  allocationsEqual,
  assertPreviewStage,
  assertProdGitState,
  buildSmokeChecks,
  classifyPendingBeforeDeploy,
  decodeApplyReceipt,
  decodeBuildStamp,
  encodeApplyReceipt,
  encodeBuildStamp,
  evaluateWatchCycles,
  extractPlannedWorkers,
  extractReplacedWorkers,
  inspectWorkerDeployment,
  isBuildStampMatch,
  isCleanupOnlyWorkerReplace,
  isDefinitiveCloudflareRejection,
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
  SANDBOX_BUILD_INPUT_PATHS,
  selectRollbackReceipt,
  sendRollbackDeploymentOnce,
  verifySmokeBody,
  verifyWorkerApplyProvenance,
} from "./deployDriver.ts";
import {
  matchesPreviewImage,
  matchesPreviewSandbox,
  previewImageNamePrefix,
} from "./previewSandboxSweep.ts";

it("resolves stack targets by short name, alias, or entrypoint path", () => {
  assert.equal(resolveStackTarget("policy")?.entrypoint, "infra/plana/alchemy.run.ts");
  assert.deepEqual(resolveStackTarget("policy")?.autoRollbackWorkerIds, ["PlanaPolicyApi"]);
  assert.equal(resolveStackTarget("plana-policy")?.name, "policy");
  assert.equal(resolveStackTarget("alchemy.run.ts")?.name, "policy");
  assert.equal(resolveStackTarget("sandbox-wake")?.entrypoint, "infra/plana/sandboxWake.run.ts");
  assert.deepEqual(resolveStackTarget("sandbox-wake")?.defaultAllow, ["replace:PlanaSandboxImage"]);
  assert.equal(resolveStackTarget("bedrock")?.entrypoint, "infra/plana/aiBedrock.run.ts");
  assert.equal(resolveStackTarget("executor")?.entrypoint, "infra/executor/alchemy.run.ts");
  // Executor's only Worker is its backup monitor; Hetzner failures must never roll it back.
  assert.deepEqual(resolveStackTarget("executor")?.autoRollbackWorkerIds, []);
  assert.equal(resolveStackTarget("relay")?.entrypoint, "infra/relay/alchemy.run.ts");
  assert.deepEqual(resolveStackTarget("relay")?.autoRollbackWorkerIds, ["Api"]);
  assert.equal(resolveStackTarget("/repo/infra/plana/alchemy.run.ts", "/repo")?.name, "policy");
  assert.isUndefined(resolveStackTarget("unknown-stack"));
});

it("enforces pr-<n> ephemeral preview stage naming aligned with upstream relay sweepers", () => {
  assert.isTrue(isEphemeralPreviewStage("pr-66"));
  assert.isTrue(isEphemeralPreviewStage("pr-1"));
  assert.isFalse(isEphemeralPreviewStage("dev_minoo"));
  assert.isFalse(isEphemeralPreviewStage("prod"));
  assert.isFalse(isEphemeralPreviewStage("staging"));
  assert.isFalse(isEphemeralPreviewStage("dev"));
  assert.isFalse(isEphemeralPreviewStage("pr-0"));
  assert.throws(() => assertPreviewStage("prod"));
  assert.throws(() => assertPreviewStage("dev"));
  assert.throws(() => assertPreviewStage("dev_alice"));
  assert.deepEqual(PREVIEW_DESTROY_ORDER, [...PREVIEW_DEPLOY_ORDER].toReversed());
  assert.deepEqual(previewEnvironment("pr-66"), {
    RELAY_DOMAIN: "relay-pr-66.planasolutions.ai",
    RELAY_POLICY_STACK: "PlanaPolicy",
    RELAY_SANDBOX_WAKE_STACK: "PlanaSandboxWake",
    PLANA_AUTH_BASE_URL: "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev",
    PLANA_AUTH_ISSUER: "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev",
    PLANA_AUTH_JWKS_URL:
      "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev/api/plana-auth/jwks",
    PLANA_AUTH_AUDIENCE: "https://relay-pr-66.planasolutions.ai",
    PLANA_RELAY_URL: "https://relay-pr-66.planasolutions.ai",
    T3CODE_RELAY_URL: "https://relay-pr-66.planasolutions.ai",
    T3CODE_PREVIEW_RELAY_URL: "https://relay-pr-66.planasolutions.ai",
    T3CODE_RELAY_CLIENT_CONFIG_ENV: ".env.preview-pr-66",
    PLANA_POLICY_URL: "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev",
    PLANA_BACKUP_CREDENTIALS_URL:
      "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev/v1/sandbox-backup-credentials",
    PLANA_ACCOUNT_WEBHOOK_SECRET: "",
    APNS_ENABLED: "false",
    FCM_SERVICE_ACCOUNT: "",
    CLERK_SECRET_KEY: "",
    CLERK_PUBLISHABLE_KEY: "",
    T3CHAT_LINK_SECRET: "",
    PLANA_POSTHOG_PROJECT_TOKEN: "",
    PLANA_POSTHOG_SURVEY_ID: "",
    AXIOM_RELAY_WORKER_INGEST_TOKEN: "",
    RELAY_ALERT_NOTIFIER_ID: "",
    RELAY_WARNING_NOTIFIER_ID: "",
  });
});

it("rejects malformed CLI flags that could turn dry-runs into live mutations or traverse receipt paths", () => {
  assert.throws(
    () => parseDriverArgs(["policy", "--stage", "prod", "--allow", "--dry-run"]),
    /requires a non-option value/,
  );
  assert.throws(
    () => parseDriverArgs(["preview-destroy", "--stage", "pr-123", "--url", "--dry-run"]),
    /not supported in 'preview-destroy' mode/,
  );
  assert.throws(() => parseDriverArgs(["rollback", "--stage", "prod"]), /Missing required target/);
  assert.throws(
    () => parseDriverArgs(["relay", "--stage", "--dry-run"]),
    /requires a non-option value/,
  );
  assert.throws(() => parseDriverArgs(["policy", "--stage", "../../etc"]), /Invalid stage/);
  assert.throws(
    () => parseDriverArgs(["policy", "extra", "--stage", "dev"]),
    /Unexpected extra positional/,
  );
  assert.throws(
    () =>
      parseDriverArgs(["watch", "policy", "--stage", "dev", "--url", "http://insecure.example"]),
    /must use https:\/\//,
  );
  assert.throws(
    () => parseDriverArgs(["/tmp/unregistered.run.ts", "--stage", "dev"], "/repo"),
    /Unknown stack target/,
  );

  // Absolute paths inside repoRoot resolve to their canonical registered target (never bypassing safety checks).
  const canonicalAbs = parseDriverArgs(
    ["/repo/infra/plana/alchemy.run.ts", "--stage", "dev", "--dry-run"],
    "/repo",
  );
  assert.equal(canonicalAbs.target?.name, "policy");

  const validRollback = parseDriverArgs([
    "rollback",
    "policy",
    "--stage",
    "prod",
    "--receipt",
    "/tmp/prod.json",
    "--dry-run",
  ]);
  assert.equal(validRollback.mode, "rollback");
  assert.equal(validRollback.target?.name, "policy");
  assert.equal(validRollback.receiptPath, "/tmp/prod.json");
  assert.isTrue(validRollback.dryRun);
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

it("builds stack-specific smoke checks and strictly validates response payloads", () => {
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
      outputs: { url: "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev/" },
    }),
    [
      {
        label: "Plana Policy /health",
        url: "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev/health",
        expect: "health-ok",
      },
      {
        label: "Plana Policy JWKS",
        url: "https://plana-policy-api-pr-66.plana-marketing-site.workers.dev/api/plana-auth/jwks",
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
  assert.isFalse(verifySmokeBody("health-ok", '{"ok":false}'));
  assert.isFalse(verifySmokeBody("health-ok", '{"ok":"true"}'));
  assert.isFalse(verifySmokeBody("health-ok", '{"status":"down"}'));
  assert.isTrue(verifySmokeBody("jwks-keys", '{"keys":[{"kty":"OKP"}]}'));
  assert.isFalse(verifySmokeBody("jwks-keys", '{"keys":[]}'));
  assert.isTrue(verifySmokeBody("json-object", '{"client_id":"abc"}'));
  assert.isFalse(verifySmokeBody("json-object", "[]"));
});

it("extracts planned Cloudflare Workers, inspects split deployments, and validates rollback plans", () => {
  const workers = extractPlannedWorkers({
    resources: {
      PlanaPolicyApi: {
        action: "update",
        resource: { FQN: "PlanaPolicyApi", LogicalId: "PlanaPolicyApi", Type: "Cloudflare.Worker" },
        state: {
          attr: {
            workerName: "plana-policy-api-dev",
            accountId: "cf-acct-1",
            versionId: "ver-persisted",
          },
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
    {
      logicalId: "PlanaPolicyApi",
      fqn: "PlanaPolicyApi",
      scriptName: "plana-policy-api-dev",
      accountId: "cf-acct-1",
      action: "update",
      persistedVersionId: "ver-persisted",
      previousSecretNames: [],
    },
  ]);

  const split = inspectWorkerDeployment([
    {
      versions: [
        { versionId: "ver-canary", percentage: 10 },
        { versionId: "ver-main", percentage: 90 },
      ],
    },
  ]);
  assert.equal(split.primaryVersionId, "ver-main");
  assert.isTrue(split.isSplit);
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
    status: "applied" as const,
    workers: [
      {
        logicalId: "PlanaPolicyApi",
        scriptName: "plana-policy-api-dev",
        accountId: "cf-acct-1",
        action: "update",
        previousVersionId: "ver-prev",
        previousAllocation: [{ versionId: "ver-prev", percentage: 100 }],
        deployedVersionId: "ver-next",
        deployedDeploymentId: "dep-next",
      },
    ],
  };
  assert.deepEqual(decodeApplyReceipt(encodeApplyReceipt(receipt)), receipt);

  const liveSingle = (versionId: string) => ({
    primaryVersionId: versionId,
    isSplit: false,
    allocation: [{ versionId, percentage: 100 }],
  });

  // Valid rollback when live version and deployment ID match receipt at 100%.
  const okPlan = planWorkerRollbacks({
    receipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "dev",
    liveDeploymentsByLogicalId: new Map([["PlanaPolicyApi", liveSingle("ver-next")]]),
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-next"]]),
    automatic: false,
    force: false,
  });
  assert.isTrue(okPlan.ok);
  if (okPlan.ok) {
    assert.deepEqual(okPlan.workers[0]?.targetVersions, [
      { versionId: "ver-prev", percentage: 100 },
    ]);
  }

  // Concurrent newer deploy (ver-v3) blocks rollback without --force.
  const stalePlan = planWorkerRollbacks({
    receipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "dev",
    liveDeploymentsByLogicalId: new Map([["PlanaPolicyApi", liveSingle("ver-v3")]]),
    automatic: false,
    force: false,
  });
  assert.isFalse(stalePlan.ok);

  // Unexpected live canary split (ver-next@80% / ver-canary@20%) blocks rollback without --force.
  const liveSplitPlan = planWorkerRollbacks({
    receipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "dev",
    liveDeploymentsByLogicalId: new Map([
      [
        "PlanaPolicyApi",
        {
          primaryVersionId: "ver-next",
          isSplit: true,
          allocation: [
            { versionId: "ver-next", percentage: 80 },
            { versionId: "ver-canary", percentage: 20 },
          ],
        },
      ],
    ]),
    automatic: true,
    force: false,
  });
  assert.isFalse(liveSplitPlan.ok);

  // Unverified `applying` receipt (deployedVersionId: null) refuses rollback without --force.
  const applyingReceipt = {
    ...receipt,
    status: "applying" as const,
    workers: [{ ...receipt.workers[0]!, deployedVersionId: null }],
  };
  assert.isFalse(
    planWorkerRollbacks({
      receipt: applyingReceipt,
      expectedTarget: "policy",
      expectedStackName: "PlanaPolicy",
      expectedStage: "dev",
      liveDeploymentsByLogicalId: new Map([["PlanaPolicyApi", liveSingle("ver-v3")]]),
      automatic: false,
      force: false,
    }).ok,
  );
  assert.isTrue(
    planWorkerRollbacks({
      receipt: applyingReceipt,
      expectedTarget: "policy",
      expectedStackName: "PlanaPolicy",
      expectedStage: "dev",
      liveDeploymentsByLogicalId: new Map([["PlanaPolicyApi", liveSingle("ver-v3")]]),
      automatic: false,
      force: true,
    }).ok,
  );

  // Already rolled-back receipt blocks repeat rollback without --force.
  const repeatPlan = planWorkerRollbacks({
    receipt: { ...receipt, status: "rolled-back", rolledBack: true },
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "dev",
    liveDeploymentsByLogicalId: new Map([["PlanaPolicyApi", liveSingle("ver-next")]]),
    automatic: false,
    force: false,
  });
  assert.isFalse(repeatPlan.ok);

  // Split pre-deploy traffic blocks automatic rollback so a canary split is not collapsed silently.
  const splitReceipt = {
    ...receipt,
    workers: [
      {
        ...receipt.workers[0]!,
        previousAllocation: [
          { versionId: "ver-prev", percentage: 90 },
          { versionId: "ver-canary", percentage: 10 },
        ],
      },
    ],
  };
  const autoSplitPlan = planWorkerRollbacks({
    receipt: splitReceipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "dev",
    liveDeploymentsByLogicalId: new Map([["PlanaPolicyApi", liveSingle("ver-next")]]),
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-next"]]),
    automatic: true,
    force: false,
  });
  assert.isFalse(autoSplitPlan.ok);

  // Manual rollback preserves the recorded split allocation.
  const manualSplitPlan = planWorkerRollbacks({
    receipt: splitReceipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "dev",
    liveDeploymentsByLogicalId: new Map([["PlanaPolicyApi", liveSingle("ver-next")]]),
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-next"]]),
    automatic: false,
    force: false,
  });
  assert.isTrue(manualSplitPlan.ok);
  if (manualSplitPlan.ok) {
    assert.equal(manualSplitPlan.workers[0]?.targetVersions.length, 2);
  }

  assert.isTrue(
    allocationsEqual(
      [
        { versionId: "b", percentage: 20 },
        { versionId: "a", percentage: 80 },
      ],
      [
        { versionId: "a", percentage: 80 },
        { versionId: "b", percentage: 20 },
      ],
    ),
  );
  assert.isFalse(
    allocationsEqual(
      [
        { versionId: "a", percentage: 80 },
        { versionId: "b", percentage: 20 },
      ],
      [
        { versionId: "a", percentage: 80 },
        { versionId: "c", percentage: 20 },
      ],
    ),
  );
});

it.effect(
  "rollbackStore isolates pending from confirmed receipts and invalidates interrupted updating rows",
  () =>
    Effect.gen(function* () {
      const outputs = new Map<string, unknown>();
      const rows = new Map<string, Record<string, unknown>>();
      const keyOf = (stack: string, stage: string, fqn?: string) =>
        fqn ? `${stack}/${stage}/${fqn}` : `${stack}/${stage}`;
      const fakeState = {
        getOutput: ({ stack, stage }: { stack: string; stage: string }) =>
          Effect.sync(() => outputs.get(keyOf(stack, stage))),
        setOutput: ({ stack, stage, value }: { stack: string; stage: string; value: unknown }) =>
          Effect.sync(() => {
            outputs.set(keyOf(stack, stage), value);
            return value;
          }),
        get: ({ stack, stage, fqn }: { stack: string; stage: string; fqn: string }) =>
          Effect.sync(() => rows.get(keyOf(stack, stage, fqn))),
        set: ({
          stack,
          stage,
          fqn,
          value,
        }: {
          stack: string;
          stage: string;
          fqn: string;
          value: Record<string, unknown>;
        }) =>
          Effect.sync(() => {
            rows.set(keyOf(stack, stage, fqn), value);
            return value;
          }),
      } as unknown as StateService;

      const store = rollbackStore(fakeState, { name: "PlanaPolicy", stage: "dev" });
      const confirmedReceipt = {
        target: "policy",
        stackName: "PlanaPolicy",
        stage: "dev",
        commitSha: "aaa111",
        appliedAt: "2026-12-18T17:00:00.000Z",
        status: "applied" as const,
        workers: [
          {
            logicalId: "PlanaPolicyApi",
            scriptName: "plana-policy-api-dev",
            accountId: "cf-acct-1",
            previousVersionId: "ver-a",
            deployedVersionId: "ver-b",
          },
        ],
      };
      yield* store.save(confirmedReceipt);
      yield* store.savePending({
        ...confirmedReceipt,
        commitSha: "bbb222",
        status: "applying",
        workers: [
          {
            ...confirmedReceipt.workers[0]!,
            previousVersionId: "ver-b",
            deployedVersionId: null,
          },
        ],
      });

      // Pending receipt must not overwrite the last confirmed A->B rollback target.
      assert.equal((yield* store.load)?.workers[0]?.previousVersionId, "ver-a");
      assert.equal((yield* store.loadPending)?.workers[0]?.previousVersionId, "ver-b");

      // Invalidate an interrupted `updating` Worker state row (stripping hash/versionId from both attr and old.attr).
      rows.set(keyOf("PlanaPolicy", "dev", "PlanaPolicyApi"), {
        resourceType: "Cloudflare.Worker",
        status: "updating",
        props: {},
        attr: {
          accountId: "cf-acct-1",
          workerName: "plana-policy-api-dev",
          hash: "new-hash",
          versionId: "ver-c",
        },
        old: {
          props: {},
          bindings: [],
          attr: {
            accountId: "cf-acct-1",
            workerName: "plana-policy-api-dev",
            hash: "old-hash",
            versionId: "ver-b",
          },
        },
      });
      yield* store.invalidate("PlanaPolicyApi", confirmedReceipt.workers[0]!);
      const invalidated = rows.get(keyOf("PlanaPolicy", "dev", "PlanaPolicyApi")) as {
        attr: Record<string, unknown>;
        old: { attr: Record<string, unknown> };
      };
      assert.isUndefined(invalidated.attr.hash);
      assert.isUndefined(invalidated.attr.versionId);
      assert.isUndefined(invalidated.old.attr.hash);
      assert.isUndefined(invalidated.old.attr.versionId);

      // Rolled-back applying receipt (deployedVersionId: null) still persists rolled-back status.
      yield* store.save({
        ...confirmedReceipt,
        status: "rolled-back",
        rolledBack: true,
        workers: [{ ...confirmedReceipt.workers[0]!, deployedVersionId: null }],
      });
      assert.equal((yield* store.load)?.status, "rolled-back");
      yield* store.clearPending();
      assert.isUndefined(yield* store.loadPending);
    }),
);

it("parses --break-lease independently of --force across all mutating modes and rejects it on read-only modes", () => {
  const deployArgs = parseDriverArgs(["policy", "--stage", "prod", "--force"]);
  assert.isTrue(deployArgs.force);
  assert.isFalse(deployArgs.breakLease);

  const breakArgs = parseDriverArgs(["policy", "--stage", "prod", "--break-lease"]);
  assert.isFalse(breakArgs.force);
  assert.isTrue(breakArgs.breakLease);

  const destroyArgs = parseDriverArgs(["preview-destroy", "--stage", "pr-66", "--break-lease"]);
  assert.isTrue(destroyArgs.breakLease);

  const rollbackArgs = parseDriverArgs(["rollback", "policy", "--stage", "prod", "--break-lease"]);
  assert.isTrue(rollbackArgs.breakLease);
  assert.isFalse(rollbackArgs.force);

  assert.throws(
    () => parseDriverArgs(["drift", "policy", "--stage", "dev", "--break-lease"]),
    /not supported in 'drift' mode/,
  );
  assert.throws(
    () => parseDriverArgs(["watch", "policy", "--stage", "dev", "--break-lease"]),
    /not supported in 'watch' mode/,
  );

  // Unsupported numeric pr-* stages, non-canonical hyphen aliases, and non-preview targets on
  // pr-<n> must fail closed across deploy, rollback, drift, and watch.
  assert.throws(
    () => parseDriverArgs(["policy", "--stage", "pr-123456789"]),
    /Invalid preview stage/,
  );
  assert.throws(() => parseDriverArgs(["policy", "--stage", "pr-0"]), /Invalid preview stage/);
  assert.throws(() => parseDriverArgs(["policy", "--stage", "pr--1"]), /Invalid stage/);
  assert.throws(() => parseDriverArgs(["policy", "--stage", "pr-1-"]), /Invalid stage/);
  assert.throws(() => parseDriverArgs(["rollback", "policy", "--stage", "pr--1"]), /Invalid stage/);
  assert.throws(
    () => parseDriverArgs(["executor", "--stage", "pr-66"]),
    /not supported on ephemeral preview stage/,
  );
  assert.throws(
    () => parseDriverArgs(["bedrock", "--stage", "pr-66"]),
    /not supported on ephemeral preview stage/,
  );
  assert.throws(
    () => parseDriverArgs(["rollback", "executor", "--stage", "pr-66"]),
    /not supported on ephemeral preview stage/,
  );
  assert.throws(
    () => parseDriverArgs(["drift", "bedrock", "--stage", "pr-66"]),
    /not supported on ephemeral preview stage/,
  );
  assert.throws(
    () => parseDriverArgs(["watch", "executor", "--stage", "pr-66"]),
    /not supported on ephemeral preview stage/,
  );
  const forbidArgs = parseDriverArgs([
    "policy",
    "--stage",
    "dev",
    "--forbid-write",
    "Infisical.Secret",
  ]);
  assert.deepEqual(forbidArgs.forbidWriteTypes, ["Infisical.Secret"]);
});

it("verifyWorkerApplyProvenance accepts single API uploads (with optional secret cleanup) and rejects concurrent out-of-band deployments", () => {
  const prevAlloc = [{ versionId: "ver-a", percentage: 100 }];

  // Clean single API deployment A -> B passes.
  const clean = verifyWorkerApplyProvenance({
    previousDeploymentId: "dep-a",
    previousVersionId: "ver-a",
    previousAllocation: prevAlloc,
    persistedVersionId: "ver-b",
    persistedDeploymentId: "dep-b",
    deployments: [
      { id: "dep-b", source: "api", versions: [{ versionId: "ver-b", percentage: 100 }] },
      { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
    ],
  });
  assert.isTrue(clean.ok);

  // Single API script upload followed by planned API secret deletion passes only when attributed.
  const withSecretDeleteInput = {
    previousDeploymentId: "dep-a",
    previousVersionId: "ver-a",
    previousAllocation: prevAlloc,
    persistedVersionId: "ver-b2",
    persistedDeploymentId: "dep-b2",
    deployments: [
      {
        id: "dep-b2",
        source: "api",
        annotations: { workersTriggeredBy: "secret" },
        versions: [{ versionId: "ver-b2", percentage: 100 }],
      },
      { id: "dep-b1", source: "api", versions: [{ versionId: "ver-b1", percentage: 100 }] },
      { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
    ],
  };
  assert.isTrue(
    verifyWorkerApplyProvenance({ ...withSecretDeleteInput, expectedSecretRemovals: 1 }).ok,
  );
  const unexpectedSecret = verifyWorkerApplyProvenance({
    ...withSecretDeleteInput,
    expectedSecretRemovals: 0,
  });
  assert.isFalse(unexpectedSecret.ok);
  if (!unexpectedSecret.ok) {
    assert.include(unexpectedSecret.reason, "concurrent out-of-band secret change");
  }

  // Secret-triggered deployment occurring BEFORE the script upload ([B, S, A]) is rejected even
  // when expectedSecretRemovals >= 1 because Alchemy always uploads the script before deleting secrets.
  const secretBeforeUpload = verifyWorkerApplyProvenance({
    previousDeploymentId: "dep-a",
    previousVersionId: "ver-a",
    previousAllocation: prevAlloc,
    persistedVersionId: "ver-b",
    persistedDeploymentId: "dep-b",
    expectedSecretRemovals: 1,
    deployments: [
      { id: "dep-b", source: "api", versions: [{ versionId: "ver-b", percentage: 100 }] },
      {
        id: "dep-s",
        source: "api",
        annotations: { workersTriggeredBy: "secret" },
        versions: [{ versionId: "ver-s", percentage: 100 }],
      },
      { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
    ],
  });
  assert.isFalse(secretBeforeUpload.ok);
  if (!secretBeforeUpload.ok) {
    assert.include(secretBeforeUpload.reason, "preceded the script upload");
  }

  // Missing persistedDeploymentId on a changed Worker fails closed.
  const missingDepId = verifyWorkerApplyProvenance({
    previousDeploymentId: "dep-a",
    previousVersionId: "ver-a",
    previousAllocation: prevAlloc,
    persistedVersionId: "ver-b",
    persistedDeploymentId: null,
    deployments: [
      { id: "dep-b", source: "api", versions: [{ versionId: "ver-b", percentage: 100 }] },
      { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
    ],
  });
  assert.isFalse(missingDepId.ok);

  // Concurrent out-of-band deployment C arriving during B's apply is rejected even when Alchemy
  // read C from listScriptDeployments[0].
  const concurrent = verifyWorkerApplyProvenance({
    previousDeploymentId: "dep-a",
    previousVersionId: "ver-a",
    previousAllocation: prevAlloc,
    persistedVersionId: "ver-c",
    persistedDeploymentId: "dep-c",
    deployments: [
      { id: "dep-c", source: "api", versions: [{ versionId: "ver-c", percentage: 100 }] },
      { id: "dep-b", source: "api", versions: [{ versionId: "ver-b", percentage: 100 }] },
      { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
    ],
  });
  assert.isFalse(concurrent.ok);
  if (!concurrent.ok) {
    assert.isFalse(concurrent.retryable);
    assert.include(concurrent.reason, "concurrent out-of-band deployment");
  }

  // Non-API out-of-band deployment (wrangler/dash) is rejected.
  const wrangler = verifyWorkerApplyProvenance({
    previousDeploymentId: "dep-a",
    previousVersionId: "ver-a",
    previousAllocation: prevAlloc,
    persistedVersionId: "ver-c",
    persistedDeploymentId: "dep-c",
    deployments: [
      { id: "dep-c", source: "wrangler", versions: [{ versionId: "ver-c", percentage: 100 }] },
      { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
    ],
  });
  assert.isFalse(wrangler.ok);

  // Unchanged persisted version rejects unexpected new deployments during apply.
  const unchangedWithOutOfBand = verifyWorkerApplyProvenance({
    previousDeploymentId: "dep-a",
    previousVersionId: "ver-a",
    previousAllocation: prevAlloc,
    persistedVersionId: "ver-a",
    persistedDeploymentId: "dep-a",
    deployments: [
      { id: "dep-c", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
      { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
    ],
  });
  assert.isFalse(unchangedWithOutOfBand.ok);
});

it("selectRollbackReceipt prefers confirmed over an already-promoted pending receipt sharing the same deploymentId", () => {
  const base = {
    target: "policy",
    stackName: "PlanaPolicy",
    stage: "prod",
    commitSha: "aaa111",
    appliedAt: "2026-12-18T18:00:00.000Z",
    workers: [
      {
        logicalId: "PlanaPolicyApi",
        scriptName: "plana-policy-api",
        accountId: "cf-1",
        previousVersionId: "ver-a",
        deployedVersionId: "ver-b",
      },
    ],
  };
  const confirmed = { ...base, deploymentId: "run-2", status: "applied" as const };
  const stalePending = {
    ...base,
    deploymentId: "run-2",
    status: "applying" as const,
    workers: [{ ...base.workers[0]!, deployedVersionId: null }],
  };
  // Crash between save(confirmed) and clearPending(): must not shadow confirmed receipt.
  const promoted = selectRollbackReceipt({
    pending: stalePending,
    confirmed,
    pendingChangedLive: true,
  });
  assert.equal(promoted?.source, "confirmed");

  // Genuine newer interrupted deploy (different deploymentId) with changed live version selects pending.
  const interrupted = selectRollbackReceipt({
    pending: { ...stalePending, deploymentId: "run-3" },
    confirmed,
    pendingChangedLive: true,
  });
  assert.equal(interrupted?.source, "pending");

  // Interrupted rollback that already restored live traffic finalizes without falling back to older confirmed receipt.
  const rollingBack = { ...stalePending, deploymentId: "run-3", status: "rolling-back" as const };
  const completedRollback = selectRollbackReceipt({
    pending: rollingBack,
    confirmed,
    pendingChangedLive: false,
    pendingRollbackComplete: true,
  });
  assert.equal(completedRollback?.source, "rolling-back-complete");

  const inProgressRollback = selectRollbackReceipt({
    pending: rollingBack,
    confirmed,
    pendingChangedLive: true,
    pendingRollbackComplete: false,
  });
  assert.equal(inProgressRollback?.source, "rolling-back");
});

it("classifyPendingBeforeDeploy blocks unresolved rollbacks and diverged pending applies, and finalizes completed rollbacks", () => {
  const base = {
    target: "policy",
    stackName: "PlanaPolicy",
    stage: "prod",
    commitSha: "aaa111",
    appliedAt: "2026-12-18T18:00:00.000Z",
    deploymentId: "run-2",
    workers: [
      {
        logicalId: "PlanaPolicyApi",
        scriptName: "plana-policy-api",
        accountId: "cf-1",
        previousVersionId: "ver-a",
        deployedVersionId: "ver-b",
      },
    ],
  };

  assert.equal(
    classifyPendingBeforeDeploy({
      pending: undefined,
      confirmed: undefined,
      pendingMatchesBaseline: true,
      force: false,
    }).action,
    "proceed",
  );

  const finalize = classifyPendingBeforeDeploy({
    pending: { ...base, status: "rolling-back" },
    confirmed: { ...base, deploymentId: "run-1", status: "applied" },
    pendingMatchesBaseline: true,
    force: false,
  });
  assert.equal(finalize.action, "finalize-rollback");

  const blockRollback = classifyPendingBeforeDeploy({
    pending: { ...base, status: "rolling-back" },
    confirmed: { ...base, deploymentId: "run-1", status: "applied" },
    pendingMatchesBaseline: false,
    force: true,
  });
  assert.equal(blockRollback.action, "block");

  // Legacy receipts without deploymentId must never compare equal as already-promoted.
  const { deploymentId: _omitted, ...legacyBase } = base;
  assert.isFalse(
    isPendingAlreadyPromoted(
      { ...legacyBase, status: "applying" },
      { ...legacyBase, status: "applied" },
    ),
  );
  assert.isTrue(
    isPendingAlreadyPromoted(
      { ...base, deploymentId: "run-9", status: "applying" },
      { ...base, deploymentId: "run-9", status: "applied" },
    ),
  );
  assert.isFalse(
    isPendingAlreadyPromoted(
      { ...base, deploymentId: "run-9", status: "applying" },
      { ...base, deploymentId: "run-8", status: "applied" },
    ),
  );

  const blockDivergedApply = classifyPendingBeforeDeploy({
    pending: {
      ...base,
      status: "applying",
      workers: [{ ...base.workers[0]!, deployedVersionId: null }],
    },
    confirmed: { ...base, deploymentId: "run-1", status: "applied" },
    pendingMatchesBaseline: false,
    force: false,
  });
  assert.equal(blockDivergedApply.action, "block");

  const forceDivergedApply = classifyPendingBeforeDeploy({
    pending: {
      ...base,
      status: "applying",
      workers: [{ ...base.workers[0]!, deployedVersionId: null }],
    },
    confirmed: { ...base, deploymentId: "run-1", status: "applied" },
    pendingMatchesBaseline: false,
    force: true,
  });
  assert.equal(forceDivergedApply.action, "proceed");

  const promotedPending = classifyPendingBeforeDeploy({
    pending: {
      ...base,
      status: "applying",
      workers: [{ ...base.workers[0]!, deployedVersionId: null }],
    },
    confirmed: { ...base, status: "applied" },
    pendingMatchesBaseline: false,
    force: false,
  });
  assert.equal(promotedPending.action, "proceed");
});

it("matchesPreviewImage matches only exact Alchemy 16-char base32 suffixes for non-truncated preview stages", () => {
  assert.equal(previewImageNamePrefix("pr-66"), "planasandboxwake-planasandboximage-pr-66-");
  assert.isTrue(
    matchesPreviewImage(
      { name: "planasandboxwake-planasandboximage-pr-66-ci2fm6asgrlhqeru", platform: false },
      "pr-66",
    ),
  );
  // A distinct durable stage like `pr-66-test` must never match `pr-66`.
  assert.isFalse(
    matchesPreviewImage(
      { name: "planasandboxwake-planasandboximage-pr-66-test-ci2fm6asgrlhqeru", platform: false },
      "pr-66",
    ),
  );
  // Non-base32 digits (`0`, `1`, `8`, `9`) or wrong suffix lengths are rejected.
  assert.isFalse(
    matchesPreviewImage(
      { name: "planasandboxwake-planasandboximage-pr-66-abcdef1234567890", platform: false },
      "pr-66",
    ),
  );
  assert.isFalse(
    matchesPreviewImage(
      { name: "planasandboxwake-planasandboximage-pr-66-ci2fm6asgrlhqeru", platform: true },
      "pr-66",
    ),
  );
  assert.isFalse(
    matchesPreviewImage(
      { name: "planasandboxwake-planasandboximage-dev-ci2fm6asgrlhqeru", platform: false },
      "pr-66",
    ),
  );
  assert.isFalse(
    matchesPreviewImage(
      { name: "planasandboxwake-planasandboximage-dev-ci2fm6asgrlhqeru", platform: false },
      "dev",
    ),
  );
  // Preview stages > 8 digits are rejected so image names can never hit Daytona's 63-char truncation.
  assert.isFalse(isEphemeralPreviewStage("pr-123456789"));
});

it("matchesPreviewSandbox scopes Daytona cleanup strictly to pr-<n> prefix and Alchemy ownership labels", () => {
  assert.isTrue(
    matchesPreviewSandbox(
      {
        name: "pr-66-env-123",
        status: "paused",
        labels: { "alchemy.stack": "PlanaSandboxWake", "alchemy.stage": "pr-66" },
      },
      "pr-66",
    ),
  );
  assert.isFalse(
    matchesPreviewSandbox(
      {
        name: "pr-66-env-123",
        status: "paused",
        labels: { "alchemy.stack": "PlanaSandboxWake", "alchemy.stage": "dev" },
      },
      "pr-66",
    ),
  );
  assert.isFalse(
    matchesPreviewSandbox(
      {
        name: "env-123",
        status: "running",
        labels: { "alchemy.stack": "PlanaSandboxWake", "alchemy.stage": "pr-66" },
      },
      "pr-66",
    ),
  );
  assert.isFalse(
    matchesPreviewSandbox(
      {
        name: "pr-66-env-123",
        status: "deleted",
        labels: { "alchemy.stack": "PlanaSandboxWake", "alchemy.stage": "pr-66" },
      },
      "pr-66",
    ),
  );
});

it("matches content-hashed build stamps only when version, inputs, and both artifact digests match", () => {
  const stamp = {
    version: "0.0.51-plana.1797600000",
    inputsDigest: "aaa111",
    tarballSha256: "bbb222",
    sandboxFilesSha256: "ccc333",
    builtAt: "2026-12-18T17:00:00.000Z",
  };
  const decoded = decodeBuildStamp(encodeBuildStamp(stamp));
  assert.deepEqual(decoded, stamp);

  assert.isTrue(
    isBuildStampMatch(decoded, {
      version: stamp.version,
      inputsDigest: stamp.inputsDigest,
      tarballSha256: stamp.tarballSha256,
      sandboxFilesSha256: stamp.sandboxFilesSha256,
    }),
  );
  assert.isFalse(
    isBuildStampMatch(decoded, {
      version: stamp.version,
      inputsDigest: "changed-input",
      tarballSha256: stamp.tarballSha256,
      sandboxFilesSha256: stamp.sandboxFilesSha256,
    }),
  );
  assert.isFalse(
    isBuildStampMatch(decoded, {
      version: stamp.version,
      inputsDigest: stamp.inputsDigest,
      tarballSha256: null,
      sandboxFilesSha256: stamp.sandboxFilesSha256,
    }),
  );
  assert.isFalse(
    isBuildStampMatch(decoded, {
      version: stamp.version,
      inputsDigest: stamp.inputsDigest,
      tarballSha256: stamp.tarballSha256,
      sandboxFilesSha256: "tampered-bundle",
    }),
  );
});

it("evaluates post-deploy watch cycles tolerating one isolated transport blip while failing on HTTP errors or persistent blips", () => {
  const okHealth = { route: "/health", kind: "ok" as const, status: 200 };
  const okJwks = { route: "/jwks", kind: "ok" as const, status: 200 };
  const blipHealth = { route: "/health", kind: "transport-blip" as const, detail: "ETIMEDOUT" };

  // A single isolated transport blip in a 12-observation single-route watch (60s @ 5s) must NOT trigger rollback.
  const singleRouteWatch = Array.from({ length: 12 }, (_, index) =>
    index === 4 ? [blipHealth] : [okHealth],
  );
  const isolatedVerdict = evaluateWatchCycles(singleRouteWatch);
  assert.isTrue(isolatedVerdict.ok);
  assert.equal(isolatedVerdict.reason, "healthy");
  assert.equal(isolatedVerdict.transportBlips, 1);

  // Two non-consecutive transport blips in 12 observations (> max(1, floor(5% * 12))) fail on ratio.
  const noisyWatch = Array.from({ length: 12 }, (_, index) =>
    index === 2 || index === 8 ? [blipHealth] : [okHealth],
  );
  const ratioFail = evaluateWatchCycles(noisyWatch);
  assert.isFalse(ratioFail.ok);
  assert.equal(ratioFail.reason, "transport-blip-ratio");

  // Real HTTP error fails immediately on first observed cycle.
  const httpFail = evaluateWatchCycles([
    [okHealth, { route: "/jwks", kind: "http-error", status: 500, detail: "HTTP 500" }],
  ]);
  assert.isFalse(httpFail.ok);
  assert.equal(httpFail.reason, "http-error");

  // Two consecutive transport blips on the same route fail immediately.
  const streakFail = evaluateWatchCycles([
    [blipHealth, okJwks],
    [blipHealth, okJwks],
  ]);
  assert.isFalse(streakFail.ok);
  assert.equal(streakFail.reason, "persistent-transport-failure");

  // A short watch with zero healthy observations for a route must fail even with only 1 blip.
  const zeroOkFail = evaluateWatchCycles([[blipHealth]]);
  assert.isFalse(zeroOkFail.ok);
  assert.equal(zeroOkFail.reason, "no-healthy-observation");
});

it("previewEnvironment masks inherited dev Relay credentials and isolates client config env path", () => {
  const env = previewEnvironment("pr-66", "/workspace/t3-plana");
  assert.equal(env.T3CODE_RELAY_CLIENT_CONFIG_ENV, "/workspace/t3-plana/.env.preview-pr-66");
  assert.equal(env.PLANA_ACCOUNT_WEBHOOK_SECRET, "");
  assert.equal(env.APNS_ENABLED, "false");
  assert.equal(env.FCM_SERVICE_ACCOUNT, "");
  assert.equal(env.CLERK_SECRET_KEY, "");
  assert.equal(env.CLERK_PUBLISHABLE_KEY, "");
  assert.equal(env.T3CHAT_LINK_SECRET, "");
  assert.equal(env.PLANA_POSTHOG_PROJECT_TOKEN, "");
  assert.equal(env.PLANA_POSTHOG_SURVEY_ID, "");
  assert.equal(env.AXIOM_RELAY_WORKER_INGEST_TOKEN, "");
  assert.equal(env.RELAY_ALERT_NOTIFIER_ID, "");
  assert.equal(env.RELAY_WARNING_NOTIFIER_ID, "");
});

it("planWorkerRollbacks rejects a newer deployment serving the same versionId unless forced", () => {
  const receipt = {
    target: "policy",
    stackName: "PlanaPolicy",
    stage: "prod",
    commitSha: "bbb222",
    appliedAt: "2026-12-18T19:00:00.000Z",
    deploymentId: "run-2",
    status: "applied" as const,
    workers: [
      {
        logicalId: "PlanaPolicyApi",
        scriptName: "plana-policy-api",
        accountId: "cf-1",
        action: "update",
        previousVersionId: "ver-a",
        deployedVersionId: "ver-b",
        deployedDeploymentId: "dep-2",
      },
    ],
  };

  const liveDeployments = new Map([
    [
      "PlanaPolicyApi",
      {
        primaryVersionId: "ver-b",
        isSplit: false,
        allocation: [{ versionId: "ver-b", percentage: 100 }],
      },
    ],
  ]);

  // Same versionId (ver-b) served by a newer deployment (dep-4) must refuse automatic and non-forced rollback.
  const newerDeployment = planWorkerRollbacks({
    receipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "prod",
    liveDeploymentsByLogicalId: liveDeployments,
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-4"]]),
    automatic: true,
    force: false,
  });
  assert.isFalse(newerDeployment.ok);
  if (!newerDeployment.ok) {
    assert.include(newerDeployment.reason, "does not match receipt deployment");
  }

  // Exact matching deployment ID (dep-2) proceeds cleanly.
  const matchingDeployment = planWorkerRollbacks({
    receipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "prod",
    liveDeploymentsByLogicalId: liveDeployments,
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-2"]]),
    automatic: true,
    force: false,
  });
  assert.isTrue(matchingDeployment.ok);

  // Explicit --force overrides deployment ID mismatch on manual rollback.
  const forced = planWorkerRollbacks({
    receipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "prod",
    liveDeploymentsByLogicalId: liveDeployments,
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-4"]]),
    automatic: false,
    force: true,
  });
  assert.isTrue(forced.ok);

  // Legacy receipts lacking `deployedDeploymentId` still decode cleanly, refuse non-forced rollback
  // (preventing same-version C/d3 -> B/d4 bypass), and require explicit `--force`.
  const legacyReceipt = decodeApplyReceipt(
    JSON.stringify({
      ...receipt,
      workers: [
        {
          logicalId: "PlanaPolicyApi",
          scriptName: "plana-policy-api",
          accountId: "cf-1",
          action: "update",
          previousVersionId: "ver-a",
          deployedVersionId: "ver-b",
        },
      ],
    }),
  );
  const legacyNonForced = planWorkerRollbacks({
    receipt: legacyReceipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "prod",
    liveDeploymentsByLogicalId: liveDeployments,
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-4"]]),
    automatic: false,
    force: false,
  });
  assert.isFalse(legacyNonForced.ok);
  if (!legacyNonForced.ok) {
    assert.include(legacyNonForced.reason, "no recorded deployed deployment ID");
  }
  const legacyForced = planWorkerRollbacks({
    receipt: legacyReceipt,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "prod",
    liveDeploymentsByLogicalId: liveDeployments,
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-4"]]),
    automatic: false,
    force: true,
  });
  assert.isTrue(legacyForced.ok);

  // Ambiguous rollback marker blocks blind resubmission until operator explicitly passes --force.
  const ambiguousMarker = {
    ...receipt,
    status: "rolling-back" as const,
    ambiguousShift: true,
  };
  const blindResubmit = planWorkerRollbacks({
    receipt: ambiguousMarker,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "prod",
    liveDeploymentsByLogicalId: liveDeployments,
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-2"]]),
    automatic: false,
    force: false,
  });
  assert.isFalse(blindResubmit.ok);
  if (!blindResubmit.ok) {
    assert.include(blindResubmit.reason, "ambiguous request state");
  }
  // Legacy rolling-back marker (without ambiguousShift) also blocks blind resubmission.
  const legacyRollingBack = {
    ...receipt,
    status: "rolling-back" as const,
  };
  assert.isFalse(
    planWorkerRollbacks({
      receipt: legacyRollingBack,
      expectedTarget: "policy",
      expectedStackName: "PlanaPolicy",
      expectedStage: "prod",
      liveDeploymentsByLogicalId: liveDeployments,
      liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-2"]]),
      automatic: false,
      force: false,
    }).ok,
  );
  const forcedResubmit = planWorkerRollbacks({
    receipt: ambiguousMarker,
    expectedTarget: "policy",
    expectedStackName: "PlanaPolicy",
    expectedStage: "prod",
    liveDeploymentsByLogicalId: liveDeployments,
    liveDeploymentIdsByLogicalId: new Map([["PlanaPolicyApi", "dep-2"]]),
    automatic: false,
    force: true,
  });
  assert.isTrue(forcedResubmit.ok);
});

it.effect("rollbackStore.clearAll deletes both confirmed and pending preview receipt stages", () =>
  Effect.gen(function* () {
    const deleted: Array<{ readonly stack: string; readonly stage?: string }> = [];
    const outputs = new Map<string, unknown>();
    const fakeState = {
      getOutput: ({ stack, stage }: { stack: string; stage: string }) =>
        Effect.sync(() => outputs.get(`${stack}:${stage}`)),
      setOutput: ({ stack, stage, value }: { stack: string; stage: string; value: unknown }) =>
        Effect.sync(() => {
          outputs.set(`${stack}:${stage}`, value);
        }),
      deleteStack: (request: { stack: string; stage?: string }) =>
        Effect.sync(() => {
          deleted.push(request);
          outputs.delete(`${request.stack}:${request.stage}`);
        }),
    } as unknown as StateService;

    const store = rollbackStore(fakeState, { name: "PlanaPolicy", stage: "pr-66" });
    const receipt = {
      target: "policy",
      stackName: "PlanaPolicy",
      stage: "pr-66",
      commitSha: "aaa111",
      appliedAt: "2026-12-18T19:00:00.000Z",
      deploymentId: "run-1",
      workers: [
        {
          logicalId: "PlanaPolicyApi",
          scriptName: "plana-policy-api-pr-66",
          accountId: "cf-1",
          previousVersionId: "ver-a",
          deployedVersionId: "ver-b",
        },
      ],
    };
    yield* store.save(receipt);
    yield* store.saveRollingBack(receipt);
    assert.isDefined(yield* store.load);
    assert.isDefined(yield* store.loadPending);

    // File-based recovery marker stays isolated from confirmed and unrelated pending receipts,
    // and marks `ambiguousShift: true` so blind resubmission is blocked without --force.
    const fileReceipt = { ...receipt, deploymentId: "file-run-0" };
    yield* store.saveFileRecovery(fileReceipt);
    assert.equal((yield* store.loadFileRecovery)?.deploymentId, "file-run-0");
    assert.equal((yield* store.loadFileRecovery)?.status, "rolling-back");
    assert.isTrue((yield* store.loadFileRecovery)?.ambiguousShift);
    assert.equal((yield* store.load)?.deploymentId, "run-1");
    assert.equal((yield* store.loadPending)?.deploymentId, "run-1");
    yield* store.restoreFileRecovery(undefined);
    assert.isUndefined(yield* store.loadFileRecovery);
    assert.equal((yield* store.load)?.deploymentId, "run-1");
    assert.equal((yield* store.loadPending)?.deploymentId, "run-1");

    // Replacement intent persists independently (including optional anchor) and is cleared on clearAll.
    yield* store.saveReplacementIntent({
      target: "policy",
      stackName: "PlanaPolicy",
      stage: "pr-66",
      recordedAt: "2026-12-18T21:00:00.000Z",
      workers: [
        {
          logicalId: "PlanaPolicyApi",
          fqn: "PlanaPolicy/pr-66/PlanaPolicyApi",
          previousScriptName: "plana-policy-api-pr-66",
          previousAccountId: "cf-1",
          anchor: {
            accountId: "cf-1",
            scriptName: "plana-policy-api-pr-66-new",
            previousDeploymentId: "dep-1",
            previousVersionId: "ver-1",
            previousAllocation: [{ versionId: "ver-1", percentage: 100 }],
            previousSecretNames: ["SECRET_A"],
            requireUnchanged: true,
          },
        },
        {
          logicalId: "SandboxWake",
          fqn: "PlanaPolicy/pr-66/SandboxWake",
          anchor: {
            accountId: "cf-1",
            scriptName: null,
            previousDeploymentId: null,
            previousVersionId: null,
            previousAllocation: [],
            previousSecretNames: [],
            allowPrecreate: false,
            precreatePolicyVersion: 2,
          },
        },
        {
          logicalId: "ForcedWorker",
          fqn: "PlanaPolicy/pr-66/ForcedWorker",
          anchor: {
            accountId: "cf-1",
            scriptName: "forced-worker",
            previousDeploymentId: "dep-dash",
            previousVersionId: "ver-dash",
            previousAllocation: [{ versionId: "ver-dash", percentage: 100 }],
            previousSecretNames: [],
            requireChange: true,
          },
        },
      ],
    });
    const loadedIntent = yield* store.loadReplacementIntent;
    assert.equal(loadedIntent?.workers[0]?.logicalId, "PlanaPolicyApi");
    assert.equal(loadedIntent?.workers[0]?.anchor?.previousDeploymentId, "dep-1");
    assert.isTrue(loadedIntent?.workers[0]?.anchor?.requireUnchanged);
    assert.isNull(loadedIntent?.workers[1]?.anchor?.scriptName);
    assert.isNull(loadedIntent?.workers[1]?.anchor?.previousDeploymentId);
    assert.isFalse(loadedIntent?.workers[1]?.anchor?.allowPrecreate);
    assert.equal(loadedIntent?.workers[1]?.anchor?.precreatePolicyVersion, 2);
    assert.isTrue(loadedIntent?.workers[2]?.anchor?.requireChange);

    // restorePending restores an explicit prior pending receipt or clears pending cleanly.
    const priorApplying = { ...receipt, status: "applying" as const, deploymentId: "run-0" };
    yield* store.restorePending(priorApplying);
    assert.equal((yield* store.loadPending)?.deploymentId, "run-0");
    assert.equal((yield* store.loadPending)?.status, "applying");
    yield* store.restorePending(undefined);
    assert.isUndefined(yield* store.loadPending);

    yield* store.saveRollingBack(receipt);
    yield* store.saveFileRecovery(fileReceipt);
    yield* store.clearAll();
    assert.isUndefined(yield* store.load);
    assert.isUndefined(yield* store.loadPending);
    assert.isUndefined(yield* store.loadFileRecovery);
    assert.isUndefined(yield* store.loadReplacementIntent);
    assert.deepEqual(deleted, [
      { stack: "PlanaPolicyWorkerReplacementIntent", stage: "pr-66" },
      { stack: "PlanaPolicyWorkerRollbackFileRecovery", stage: "pr-66" },
      { stack: "PlanaPolicyWorkerRollbackPending", stage: "pr-66" },
      { stack: "PlanaPolicyWorkerRollback", stage: "pr-66" },
    ]);
  }),
);

it.effect(
  "extractPlannedWorkers excludes replaced Workers while extractReplacedWorkers and pruneReplacedWorkersFromReceipt handle replacements separately",
  () =>
    Effect.gen(function* () {
      const plan = {
        resources: {
          replaced: {
            action: "replace" as const,
            resource: {
              Type: "Cloudflare.Worker",
              LogicalId: "PlanaPolicyApi",
              FQN: "PlanaPolicy/prod/PlanaPolicyApi",
            },
            state: {
              attr: {
                accountId: "cf-1",
                workerName: "plana-policy-api-old",
                versionId: "ver-old",
                deploymentId: "dep-old",
              },
            },
          },
          updated: {
            action: "update" as const,
            resource: {
              Type: "Cloudflare.Worker",
              LogicalId: "AuxWorker",
              FQN: "PlanaPolicy/prod/AuxWorker",
            },
            state: {
              attr: {
                accountId: "cf-1",
                workerName: "aux-worker",
                versionId: "ver-aux",
              },
            },
          },
        },
      };
      const planned = extractPlannedWorkers(plan as never);
      assert.deepEqual(
        planned.map((w) => w.logicalId),
        ["AuxWorker"],
      );
      const replaced = extractReplacedWorkers(plan as never);
      assert.deepEqual(replaced, [
        {
          logicalId: "PlanaPolicyApi",
          fqn: "PlanaPolicy/prod/PlanaPolicyApi",
          previousScriptName: "plana-policy-api-old",
          previousAccountId: "cf-1",
          previousVersionId: "ver-old",
          previousDeploymentId: "dep-old",
        },
      ]);

      const combinedReceipt = {
        target: "policy",
        stackName: "PlanaPolicy",
        stage: "prod",
        commitSha: "aaa111",
        appliedAt: "2026-12-18T20:00:00.000Z",
        deploymentId: "run-1",
        status: "applied" as const,
        workers: [
          {
            logicalId: "PlanaPolicyApi",
            scriptName: "plana-policy-api-old",
            accountId: "cf-1",
            previousVersionId: "ver-0",
            deployedVersionId: "ver-1",
            deployedDeploymentId: "dep-1",
          },
          {
            logicalId: "AuxWorker",
            scriptName: "aux-worker",
            accountId: "cf-1",
            previousVersionId: "ver-a",
            deployedVersionId: "ver-b",
            deployedDeploymentId: "dep-b",
          },
        ],
      };
      const prunedPartial = pruneReplacedWorkersFromReceipt(
        combinedReceipt,
        new Set(["PlanaPolicyApi"]),
      );
      assert.deepEqual(
        prunedPartial?.workers.map((w) => w.logicalId),
        ["AuxWorker"],
      );
      const prunedAll = pruneReplacedWorkersFromReceipt(
        combinedReceipt,
        new Set(["PlanaPolicyApi", "AuxWorker"]),
      );
      assert.isUndefined(prunedAll);

      // Cleanup-only retry over Alchemy's native `replaced` state preserves original `old.attr`.
      const cleanupPlan = {
        resources: {
          replaced: {
            action: "replace" as const,
            resource: {
              Type: "Cloudflare.Worker",
              LogicalId: "PlanaPolicyApi",
              FQN: "PlanaPolicy/prod/PlanaPolicyApi",
            },
            state: {
              status: "replaced",
              attr: {
                accountId: "cf-1",
                workerName: "plana-policy-api-new",
                versionId: "ver-new",
                deploymentId: "dep-new",
              },
              old: {
                status: "created",
                attr: {
                  accountId: "cf-1",
                  workerName: "plana-policy-api-old",
                  versionId: "ver-old",
                  deploymentId: "dep-old",
                },
              },
            },
          },
        },
      };
      assert.deepEqual(extractReplacedWorkers(cleanupPlan as never), [
        {
          logicalId: "PlanaPolicyApi",
          fqn: "PlanaPolicy/prod/PlanaPolicyApi",
          previousScriptName: "plana-policy-api-old",
          previousAccountId: "cf-1",
          previousVersionId: "ver-old",
          previousDeploymentId: "dep-old",
        },
      ]);
      assert.isTrue(isCleanupOnlyWorkerReplace(cleanupPlan.resources.replaced as never));
      assert.isFalse(
        isCleanupOnlyWorkerReplace({ ...cleanupPlan.resources.replaced, restart: true } as never),
      );
      assert.isFalse(isCleanupOnlyWorkerReplace(plan.resources.replaced as never));

      // Excluding a forced-recovery FQN inside extractPlannedWorkers skips incomplete identity validation.
      const incompleteUpdatePlan = {
        resources: {
          incomplete: {
            action: "update" as const,
            resource: {
              Type: "Cloudflare.Worker",
              LogicalId: "PlanaPolicyApi",
              FQN: "PlanaPolicy/prod/PlanaPolicyApi",
            },
            state: { attr: { workerName: "plana-policy-api-new" } },
          },
          healthy: plan.resources.updated,
        },
      };
      assert.throws(() => extractPlannedWorkers(incompleteUpdatePlan as never), /Cannot identify/);
      assert.deepEqual(
        extractPlannedWorkers(
          incompleteUpdatePlan as never,
          new Set(["PlanaPolicy/prod/PlanaPolicyApi"]),
        ).map((worker) => worker.logicalId),
        ["AuxWorker"],
      );

      // Deep (>8) replacement chains still resolve the original gen-0 Worker attributes.
      let deepReplacementState: Record<string, unknown> = {
        status: "created",
        attr: {
          accountId: "cf-1",
          workerName: "plana-policy-gen-0",
          versionId: "ver-0",
          deploymentId: "dep-0",
        },
      };
      for (let gen = 1; gen <= 12; gen++) {
        deepReplacementState = {
          status: "replaced",
          attr: {
            accountId: "cf-1",
            workerName: `plana-policy-gen-${gen}`,
            versionId: `ver-${gen}`,
            deploymentId: `dep-${gen}`,
          },
          old: deepReplacementState,
        };
      }
      assert.deepEqual(
        extractReplacedWorkers({
          resources: {
            deep: {
              action: "replace",
              resource: {
                Type: "Cloudflare.Worker",
                LogicalId: "PlanaPolicyApi",
                FQN: "PlanaPolicy/prod/PlanaPolicyApi",
              },
              state: deepReplacementState,
            },
          },
        } as never),
        [
          {
            logicalId: "PlanaPolicyApi",
            fqn: "PlanaPolicy/prod/PlanaPolicyApi",
            previousScriptName: "plana-policy-gen-0",
            previousAccountId: "cf-1",
            previousVersionId: "ver-0",
            previousDeploymentId: "dep-0",
          },
        ],
      );

      // On Alchemy's `replaced` row, readWorkerIdentity, readWorkerDeploymentState, and invalidate
      // operate against the live replacement's top-level attrs while preserving the `old` chain.
      let writtenReplacedRow: Record<string, unknown> | undefined;
      const replacedRow = {
        kind: "resource",
        resourceType: "Cloudflare.Worker",
        status: "replaced",
        attr: {
          accountId: "cf-1",
          workerName: "plana-policy-api-new",
          versionId: "ver-new",
          deploymentId: "dep-new",
          hash: { sha256: "abc" },
        },
        old: {
          status: "created",
          attr: {
            accountId: "cf-1",
            workerName: "plana-policy-api-old",
            versionId: "ver-old",
            deploymentId: "dep-old",
          },
        },
      };
      const replacedState = {
        get: () => Effect.succeed(replacedRow),
        set: ({ value }: { value: Record<string, unknown> }) =>
          Effect.sync(() => {
            writtenReplacedRow = value;
          }),
        getOutput: () => Effect.undefined,
        setOutput: () => Effect.void,
      } as unknown as StateService;
      const replacedStore = rollbackStore(replacedState, { name: "PlanaPolicy", stage: "prod" });
      assert.deepEqual(yield* replacedStore.readWorkerIdentity("PlanaPolicy/prod/PlanaPolicyApi"), {
        accountId: "cf-1",
        scriptName: "plana-policy-api-new",
        versionId: "ver-new",
        deploymentId: "dep-new",
      });
      assert.deepEqual(
        yield* replacedStore.readWorkerDeploymentState("PlanaPolicy/prod/PlanaPolicyApi", {
          accountId: "cf-1",
          scriptName: "plana-policy-api-new",
        }),
        { versionId: "ver-new", deploymentId: "dep-new", secretNames: [] },
      );
      assert.deepEqual(
        yield* replacedStore.readWorkerDeploymentState("PlanaPolicy/prod/PlanaPolicyApi", {
          accountId: "cf-1",
          scriptName: "plana-policy-api-old",
        }),
        { versionId: null, deploymentId: null, secretNames: [] },
      );
      yield* replacedStore.invalidate("PlanaPolicy/prod/PlanaPolicyApi", {
        logicalId: "PlanaPolicyApi",
        scriptName: "plana-policy-api-new",
        accountId: "cf-1",
        previousVersionId: "ver-0",
        deployedVersionId: "ver-new",
        deployedDeploymentId: "dep-new",
      });
      assert.equal(writtenReplacedRow?.status, "replaced");
      assert.deepEqual(writtenReplacedRow?.attr, {
        accountId: "cf-1",
        workerName: "plana-policy-api-new",
      });
      assert.deepEqual(writtenReplacedRow?.old, replacedRow.old);

      // readReplacementCandidate surfaces precreated attributes from `replacing` rows for
      // pre-apply anchoring while readWorkerIdentity still treats `replacing` as incomplete.
      const replacingStore = rollbackStore(
        {
          get: () =>
            Effect.succeed({
              kind: "resource",
              resourceType: "Cloudflare.Worker",
              status: "replacing",
              instanceId: "deadbeef0123456789abcdef01234567",
              attr: {
                accountId: "cf-1",
                workerName: "plana-policy-api-replacing",
                secretNames: ["API_KEY"],
              },
            }),
          getOutput: () => Effect.undefined,
          setOutput: () => Effect.void,
        } as unknown as StateService,
        { name: "PlanaPolicy", stage: "prod" },
      );
      assert.deepEqual(
        yield* replacingStore.readReplacementCandidate("PlanaPolicy/prod/PlanaPolicyApi"),
        {
          status: "replacing",
          instanceId: "deadbeef0123456789abcdef01234567",
          accountId: "cf-1",
          scriptName: "plana-policy-api-replacing",
          secretNames: ["API_KEY"],
        },
      );
      assert.deepEqual(
        yield* replacingStore.readWorkerIdentity("PlanaPolicy/prod/PlanaPolicyApi"),
        { accountId: null, scriptName: null, versionId: null, deploymentId: null },
      );

      // Unchanged-version provenance still rejects deploymentId mismatch (e.g. an intervening 80/20 split).
      const splitMismatch = verifyWorkerApplyProvenance({
        previousDeploymentId: "dep-split",
        previousVersionId: "ver-b",
        previousAllocation: [
          { versionId: "ver-b", percentage: 80 },
          { versionId: "ver-x", percentage: 20 },
        ],
        persistedVersionId: "ver-b",
        persistedDeploymentId: "dep-b",
        deployments: [
          {
            id: "dep-split",
            source: "api",
            versions: [
              { versionId: "ver-b", percentage: 80 },
              { versionId: "ver-x", percentage: 20 },
            ],
          },
        ],
      });
      assert.isFalse(splitMismatch.ok);

      // Forward-recovery anchors (requireChange=true) reject unchanged deployments so an
      // interrupted --force retry before apply cannot legitimize a previously rejected version.
      const unchangedRecovery = verifyWorkerApplyProvenance({
        previousDeploymentId: "dep-dash",
        previousVersionId: "ver-dash",
        previousAllocation: [{ versionId: "ver-dash", percentage: 100 }],
        persistedVersionId: "ver-dash",
        persistedDeploymentId: "dep-dash",
        requireChange: true,
        deployments: [
          {
            id: "dep-dash",
            source: "dash",
            versions: [{ versionId: "ver-dash", percentage: 100 }],
          },
        ],
      });
      assert.isFalse(unchangedRecovery.ok);

      // Fresh-baseline provenance accepts Alchemy precreate + real API upload (<=2) and rejects
      // dashboard deployments or extra script uploads.
      const freshPrecreateOk = verifyWorkerApplyProvenance({
        previousDeploymentId: null,
        previousVersionId: null,
        previousAllocation: [],
        persistedVersionId: "ver-real",
        persistedDeploymentId: "dep-real",
        maxScriptDeployments: 2,
        deployments: [
          { id: "dep-real", source: "api", versions: [{ versionId: "ver-real", percentage: 100 }] },
          { id: "dep-stub", source: "api", versions: [{ versionId: "ver-stub", percentage: 100 }] },
        ],
      });
      assert.isTrue(freshPrecreateOk.ok);

      const freshDashRejected = verifyWorkerApplyProvenance({
        previousDeploymentId: null,
        previousVersionId: null,
        previousAllocation: [],
        persistedVersionId: "ver-dash",
        persistedDeploymentId: "dep-dash",
        maxScriptDeployments: 2,
        deployments: [
          {
            id: "dep-dash",
            source: "dash",
            versions: [{ versionId: "ver-dash", percentage: 100 }],
          },
          { id: "dep-real", source: "api", versions: [{ versionId: "ver-real", percentage: 100 }] },
        ],
      });
      assert.isFalse(freshDashRejected.ok);

      const freshThreeUploadsRejected = verifyWorkerApplyProvenance({
        previousDeploymentId: null,
        previousVersionId: null,
        previousAllocation: [],
        persistedVersionId: "ver-c",
        persistedDeploymentId: "dep-c",
        maxScriptDeployments: 2,
        deployments: [
          { id: "dep-c", source: "api", versions: [{ versionId: "ver-c", percentage: 100 }] },
          { id: "dep-b", source: "api", versions: [{ versionId: "ver-b", percentage: 100 }] },
          { id: "dep-stub", source: "api", versions: [{ versionId: "ver-stub", percentage: 100 }] },
        ],
      });
      assert.isFalse(freshThreeUploadsRejected.ok);

      // Acyclic fresh replacements (maxScriptDeployments=1) reject two API deployments, and
      // missing or empty deployment sources are always rejected.
      assert.isFalse(
        verifyWorkerApplyProvenance({
          previousDeploymentId: null,
          previousVersionId: null,
          previousAllocation: [],
          persistedVersionId: "ver-b",
          persistedDeploymentId: "dep-b",
          maxScriptDeployments: 1,
          deployments: [
            { id: "dep-b", source: "api", versions: [{ versionId: "ver-b", percentage: 100 }] },
            { id: "dep-a", source: "api", versions: [{ versionId: "ver-a", percentage: 100 }] },
          ],
        }).ok,
      );
      for (const badSource of [undefined, "", null]) {
        assert.isFalse(
          verifyWorkerApplyProvenance({
            previousDeploymentId: null,
            previousVersionId: null,
            previousAllocation: [],
            persistedVersionId: "ver-a",
            persistedDeploymentId: "dep-a",
            maxScriptDeployments: 1,
            deployments: [
              {
                id: "dep-a",
                source: badSource,
                versions: [{ versionId: "ver-a", percentage: 100 }],
              },
            ],
          }).ok,
        );
      }

      // readWorkerIdentity reads the new Worker identity after physical replacement without failing on old name.
      const fakeState = {
        get: () =>
          Effect.succeed({
            kind: "resource",
            resourceType: "Cloudflare.Worker",
            status: "created",
            attr: {
              accountId: "cf-1",
              workerName: "plana-policy-api-new",
              versionId: "ver-new",
              deploymentId: "dep-new",
            },
          }),
        getOutput: () => Effect.undefined,
        setOutput: () => Effect.void,
      } as unknown as StateService;
      const store = rollbackStore(fakeState, { name: "PlanaPolicy", stage: "prod" });
      const identity = yield* store.readWorkerIdentity("PlanaPolicy/prod/PlanaPolicyApi");
      assert.deepEqual(identity, {
        accountId: "cf-1",
        scriptName: "plana-policy-api-new",
        versionId: "ver-new",
        deploymentId: "dep-new",
      });
    }),
);

it("isDefinitiveCloudflareRejection separates 4xx/domain rejections from ambiguous network/5xx failures", () => {
  assert.isTrue(isDefinitiveCloudflareRejection({ _tag: "DurableObjectExportNotInCode" }));
  assert.isTrue(isDefinitiveCloudflareRejection({ _tag: "BadRequest" }));
  assert.isTrue(isDefinitiveCloudflareRejection({ _tag: "WorkerNotFound" }));
  assert.isTrue(isDefinitiveCloudflareRejection({ _tag: "CloudflareHttpError", status: 422 }));
  assert.isFalse(isDefinitiveCloudflareRejection({ _tag: "CloudflareHttpError", status: 408 }));
  assert.isFalse(isDefinitiveCloudflareRejection({ _tag: "CloudflareHttpError", status: 429 }));
  assert.isFalse(isDefinitiveCloudflareRejection({ _tag: "CloudflareHttpError", status: 502 }));
  assert.isFalse(isDefinitiveCloudflareRejection({ _tag: "GatewayTimeout" }));
  assert.isFalse(isDefinitiveCloudflareRejection({ _tag: "CloudflareParseError" }));
  assert.isFalse(isDefinitiveCloudflareRejection(new Error("socket hang up")));
  // Raw HTTP status overrides Distilled SDK error-code mapping (e.g. 503 with code 10000 -> Unauthorized).
  assert.isFalse(isDefinitiveCloudflareRejection({ _tag: "Unauthorized" }, 503));
  assert.isFalse(isDefinitiveCloudflareRejection({ _tag: "Unauthorized" }, null));
  assert.isTrue(isDefinitiveCloudflareRejection({ _tag: "DurableObjectExportNotInCode" }, 400));
});

it.effect(
  "alchemy-plan.yml covers every sandbox packer build input in PR/push filters and detect rules",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflowPath = path.resolve(
        import.meta.dirname,
        "../../../.depot/workflows/alchemy-plan.yml",
      );
      const workflow = yield* fs.readFileString(workflowPath);
      assert.include(
        workflow,
        'git diff --no-renames --name-only "$BEFORE_SHA" "$HEAD_SHA"',
        "alchemy-plan.yml must pass --no-renames so files moved out of sandbox inputs still trigger sandbox_wake",
      );
      const allStacksMatch = workflow.match(/if grep -Eq '([^']+)' <<<"\$changed"/);
      assert.isNotNull(allStacksMatch, "expected global detect regex in alchemy-plan.yml");
      const globalRegex = new RegExp(allStacksMatch![1]!);
      const branchMatches = [
        ...workflow.matchAll(/if grep -Eq '([^']+)' <<<"\$changed"; then([\s\S]*?)\n\s+fi/g),
      ];
      const sandboxRegexes = [
        globalRegex,
        ...branchMatches
          .filter((match) => match[2]!.includes("sandbox_wake=true"))
          .map((match) => new RegExp(match[1]!)),
      ];

      // Extract quoted path patterns from pull_request.paths and push.paths blocks.
      const prBlock = workflow.split("pull_request:")[1]?.split("push:")[0] ?? "";
      const pushBlock = workflow.split("push:")[1]?.split("workflow_dispatch:")[0] ?? "";
      const extractGlobs = (block: string) =>
        [...block.matchAll(/^\s*-\s+"([^"]+)"/gm)].map((m) => m[1]!);
      const prGlobs = extractGlobs(prBlock);
      const pushGlobs = extractGlobs(pushBlock);
      assert.deepEqual(prGlobs, pushGlobs, "pull_request and push path filters must stay in sync");

      const matchesGlob = (sample: string, glob: string) => {
        if (glob.endsWith("/**")) {
          const prefix = glob.slice(0, -2);
          return sample.startsWith(prefix);
        }
        return sample === glob;
      };

      for (const input of SANDBOX_BUILD_INPUT_PATHS) {
        const sampleFile = input.includes(".") ? input : `${input}/nested/sample.ts`;
        assert.isTrue(
          prGlobs.some((glob) => matchesGlob(sampleFile, glob)),
          `alchemy-plan.yml path filter missed sandbox build input '${input}' (sample '${sampleFile}')`,
        );
        assert.isTrue(
          sandboxRegexes.some((regex) => regex.test(sampleFile)),
          `alchemy-plan.yml detect job missed sandbox build input '${input}' (sample '${sampleFile}')`,
        );
      }

      // Cross-directory rename out of a monitored directory (e.g. apps/server -> evals):
      // `--no-renames` emits both the deleted source and added destination; verify source matches
      // while destination alone would not.
      const renamedOut = [
        "apps/server/scripts/threadTitleEvaluationCases.ts",
        "evals/thread-titles/cases.ts",
      ];
      assert.isFalse(sandboxRegexes.some((regex) => regex.test(renamedOut[1]!)));
      assert.isTrue(
        renamedOut.some((file) => sandboxRegexes.some((regex) => regex.test(file))),
        "detect job must trigger sandbox_wake on the deleted source path of a cross-directory rename",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "sendRollbackDeploymentOnce blocks retries on retryable 503s and keeps ambiguous statuses non-definitive even when SDK maps code 10000 to Unauthorized",
  () =>
    Effect.gen(function* () {
      const makeContext = (status: number, code: number, onRequest: () => void) =>
        Layer.build(
          Layer.mergeAll(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() => {
                  onRequest();
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      JSON.stringify({
                        success: false,
                        errors: [{ code, message: `mock ${status}/${code}` }],
                        messages: [],
                        result: null,
                      }),
                      { status, headers: { "content-type": "application/json" } },
                    ),
                  );
                }),
              ),
            ),
            Layer.succeed(
              CloudflareCredentials.Credentials,
              Effect.succeed(
                CloudflareCredentials.apiTokenCredentials({
                  apiToken: Redacted.make("test-token"),
                }),
              ),
            ),
            Layer.succeed(CloudflareRetry.Retry, {
              while: (error) =>
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                (error as { readonly _tag: unknown })._tag === "ServiceUnavailable",
              backoff: { baseMs: 1, factor: 1, capMs: 1, maxRetries: 2 },
            }),
          ),
        );

      // Control run: raw SDK call with HTTP 503 + code 10013 (ServiceUnavailable) DOES retry.
      let controlPosts = 0;
      const controlCtx = yield* makeContext(503, 10013, () => {
        controlPosts += 1;
      });
      const controlExit = yield* Effect.exit(
        CloudflareWorkers.createScriptDeployment({
          accountId: "cf-acct-1",
          scriptName: "plana-policy-api",
          strategy: "percentage",
          versions: [{ versionId: "ver-a", percentage: 100 }],
        }).pipe(Effect.provideContext(controlCtx)),
      );
      assert.equal(controlExit._tag, "Failure");
      assert.isAbove(controlPosts, 1, "control fixture must trigger SDK retries");

      // Shipped helper on HTTP 503 + code 10013: strictly 1 POST, non-definitive (preserves marker).
      let guardedPosts = 0;
      const guardedCtx = yield* makeContext(503, 10013, () => {
        guardedPosts += 1;
      });
      const transientOutcome = yield* sendRollbackDeploymentOnce({
        context: guardedCtx,
        accountId: "cf-acct-1",
        scriptName: "plana-policy-api",
        force: false,
        versions: [{ versionId: "ver-a", percentage: 100 }],
        reason: "test",
      });
      assert.isFalse(transientOutcome.ok);
      assert.equal(guardedPosts, 1, "rollback deployment POST must execute strictly once");
      if (!transientOutcome.ok) {
        assert.equal(transientOutcome.httpStatus, 503);
        assert.isFalse(transientOutcome.definitiveRejection);
      }

      // Shipped helper on HTTP 503 + code 10000 (SDK maps to Unauthorized): raw status 503 still
      // marks it non-definitive so rolling-back marker is preserved.
      let masked503Posts = 0;
      const masked503Ctx = yield* makeContext(503, 10000, () => {
        masked503Posts += 1;
      });
      const masked503Outcome = yield* sendRollbackDeploymentOnce({
        context: masked503Ctx,
        accountId: "cf-acct-1",
        scriptName: "plana-policy-api",
        force: false,
        versions: [{ versionId: "ver-a", percentage: 100 }],
        reason: "test",
      });
      assert.isFalse(masked503Outcome.ok);
      assert.equal(masked503Posts, 1);
      if (!masked503Outcome.ok) {
        assert.equal(masked503Outcome.httpStatus, 503);
        assert.isFalse(masked503Outcome.definitiveRejection);
      }

      // Shipped helper on HTTP 400 + code 10064 (BadRequest / definitive 4xx): definitiveRejection is true.
      let rejectedPosts = 0;
      const rejectedCtx = yield* makeContext(400, 10064, () => {
        rejectedPosts += 1;
      });
      const rejectedOutcome = yield* sendRollbackDeploymentOnce({
        context: rejectedCtx,
        accountId: "cf-acct-1",
        scriptName: "plana-policy-api",
        force: false,
        versions: [{ versionId: "ver-a", percentage: 100 }],
        reason: "test",
      });
      assert.isFalse(rejectedOutcome.ok);
      assert.equal(rejectedPosts, 1);
      if (!rejectedOutcome.ok) {
        assert.equal(rejectedOutcome.httpStatus, 400);
        assert.isTrue(rejectedOutcome.definitiveRejection);
      }
    }),
);
