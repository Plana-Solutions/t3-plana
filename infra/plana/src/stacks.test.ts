import * as AWS from "@alchemy.run/aws";
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { AuthProviders, Stage } from "alchemy";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { SuppressMissingProviderConfig } from "alchemy/Auth/Profile";
import * as Output from "alchemy/Output";
import { tryFindProviderRegistrationByType } from "alchemy/Provider";
import type { CompiledStack } from "alchemy/Stack";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import aiBedrockStack from "../aiBedrock.run.ts";
import aiSpendStack from "../aiSpend.run.ts";
import policyStack from "../alchemy.run.ts";
import ciStack from "../ci.run.ts";
import sandboxWakeStack from "../sandboxWake.run.ts";
import { POLICY_PROD_DOMAIN } from "./sandboxBackup.ts";

// Alchemy still appends ProcessEnv to an empty list. Keep Infisical and local .env out of fixtures.
vi.mock("./stackSecrets.ts", () => ({ planaStackSecrets: () => [] }));

const offlineServices = Layer.mergeAll(
  AlchemyContextLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto, Digest.layerWebCrypto),
    ),
  ),
  Layer.succeed(AuthProviders, {}),
  Layer.succeed(SuppressMissingProviderConfig, true),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("stack-compilation-must-not-call-cloud-api")),
  ),
);

const offlineAwsEnvironment = Layer.succeed(
  AWS.AWSEnvironment,
  Effect.succeed({
    accountId: "225602822793",
    region: "eu-north-1",
    credentials: Effect.die("stack-compilation-must-not-resolve-aws-credentials"),
  }),
);

const replaceProcessEnv = (env: Record<string, string>) => {
  const previous = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key !== "PATH" && key !== "HOME") {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
  }
  return previous;
};

const restoreProcessEnv = (previous: NodeJS.ProcessEnv) => {
  for (const key of Object.keys(process.env)) {
    if (!(key in previous)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(previous)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
};

// Snapshot and replace process.env around each offline stack compile because
// stackConfigLayer appends ProcessEnv() at the end of every stack's secrets chain.
const withIsolatedEnv = <A, E, R>(env: Record<string, string>, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => replaceProcessEnv(env)),
    () => effect,
    (previous) => Effect.sync(() => restoreProcessEnv(previous)),
  );

const DURABLE_RESOURCE_TYPES = new Set([
  "Cloudflare.D1Database",
  "Cloudflare.R2.Bucket",
  "Cloudflare.AI.Gateway",
  "Cloudflare.SecretsStore",
  "Axiom.Dataset",
]);

interface CrossStackRef {
  readonly stack: string;
  readonly resourceId: string;
  readonly type: string | undefined;
}

const collectCrossStackRefs = (
  value: unknown,
  seen = new WeakSet<object>(),
): ReadonlyArray<CrossStackRef> => {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return [];
  if (Output.isExpr(value)) {
    const node: unknown = Reflect.get(value, Output.ExprSymbol) ?? value;
    if (node === null || (typeof node !== "object" && typeof node !== "function")) return [];
    if (Output.isRefExpr(node)) {
      if (node.stack === undefined) return [];
      const stableType =
        typeof node.stables?.Type === "string" ? (node.stables.Type as string) : undefined;
      return [{ stack: node.stack, resourceId: node.resourceId, type: stableType }];
    }
    if (seen.has(node)) return [];
    seen.add(node);
    const expr = node as Output.Expr;
    if (Output.isAllExpr(expr)) {
      return expr.outs.flatMap((entry) => collectCrossStackRefs(entry, seen));
    }
    if (
      Output.isPropExpr(expr) ||
      Output.isApplyExpr(expr) ||
      Output.isEffectExpr(expr) ||
      Output.isFlatMapExpr(expr) ||
      Output.isNamedExpr(expr)
    ) {
      return collectCrossStackRefs(expr.expr, seen);
    }
    return [];
  }
  if (seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectCrossStackRefs(item, seen));
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return [];
  return Object.values(value).flatMap((item) => collectCrossStackRefs(item, seen));
};

const stackCrossStackRefs = (compiled: CompiledStack): ReadonlyArray<CrossStackRef> => {
  const all = [
    ...Object.values(compiled.resources).flatMap((resource) =>
      collectCrossStackRefs(resource.Props),
    ),
    ...Object.values(compiled.bindings)
      .flat()
      .flatMap((binding) => collectCrossStackRefs(binding.data)),
    ...collectCrossStackRefs(compiled.output),
  ];
  return [...new Map(all.map((ref) => [`${ref.stack}/${ref.resourceId}`, ref])).values()];
};

const assertProvidersAndActions = (compiled: CompiledStack, label: string) =>
  Effect.gen(function* () {
    const resources = Object.values(compiled.resources);
    assert.isAbove(resources.length, 0, `${label}: expected declared resources`);

    for (const resource of resources) {
      const provider = yield* tryFindProviderRegistrationByType(resource.Type).pipe(
        Effect.provideContext(compiled.services),
      );
      assert.isTrue(
        Option.isSome(provider),
        `${label}: missing provider for ${resource.Type} (${resource.FQN})`,
      );
    }

    for (const action of Object.values(compiled.actions)) {
      assert.equal(action.Kind, "action", `${label}: ${action.FQN}`);
      assert.equal(typeof action.Run, "function", `${label}: ${action.FQN}`);
    }
  });

const assertDurableRetention = (
  compiled: CompiledStack,
  stage: "prod" | "dev" | "pr-66",
  label: string,
) => {
  const durable = Object.values(compiled.resources).filter((resource) =>
    DURABLE_RESOURCE_TYPES.has(resource.Type),
  );
  assert.isAbove(durable.length, 0, `${label}: expected durable resources`);
  for (const resource of durable) {
    const expected =
      stage === "pr-66"
        ? "destroy"
        : stage === "prod" && resource.LogicalId.startsWith("CompanyFiles")
          ? "protect"
          : "retain";
    assert.equal(
      resource.RemovalPolicy,
      expected,
      `${label}: ${resource.Type}:${resource.FQN} RemovalPolicy`,
    );
  }
};

const decodeWorkerProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    domain: Schema.optionalKey(Schema.Unknown),
    workersDev: Schema.optionalKey(Schema.Boolean),
    routes: Schema.optionalKey(
      Schema.Array(Schema.Struct({ pattern: Schema.String, zoneName: Schema.String })),
    ),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

const decodeBucketProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    jurisdiction: Schema.optionalKey(Schema.String),
    forceDestroy: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeBedrockUserProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    path: Schema.String,
    inlinePolicies: Schema.Record(
      Schema.String,
      Schema.Struct({
        Statement: Schema.Array(
          Schema.Struct({
            Action: Schema.Array(Schema.String),
            Resource: Schema.Array(Schema.String),
          }),
        ),
      }),
    ),
  }),
);

const decodeCiIdentityProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    oidcAuth: Schema.Struct({
      boundClaims: Schema.Struct({
        repository: Schema.String,
        ref: Schema.String,
        event_name: Schema.String,
        workflow: Schema.String,
      }),
    }),
  }),
);

const policyEnvFor = (stage: "prod" | "dev" | "pr-66", providers?: "anthropic" | "none") => ({
  CLOUDFLARE_ACCOUNT_ID: "00000000000000000000000000000000",
  CLOUDFLARE_API_TOKEN: "cf-synthetic-test",
  ANTHROPIC_API_KEY: "sk-ant-synthetic-test",
  AZURE_OPENAI_API_KEY: "azure-synthetic-test",
  PLANA_SANDBOX_BACKUP_KEY: "synthetic-sandbox-backup-key",
  PLANA_FILE_ORGS: JSON.stringify(["org_acme"]),
  ...(stage === "prod"
    ? {
        PLANA_AUTH_BASE_URL: "https://dashboard.planasolutions.ai",
        PLANA_AUTH_AUDIENCE: "https://relay.planasolutions.ai",
        RESEND_API_KEY: "re_synthetic_test",
        AUTH_EMAIL_FROM: "Plana <auth@planasolutions.ai>",
      }
    : stage === "pr-66"
      ? {
          // Simulate inherited Infisical dev secrets; preview must ignore all of them.
          PLANA_AUTH_BASE_URL: "https://plana-policy-api-dev.plana-marketing-site.workers.dev",
          PLANA_AUTH_AUDIENCE: "https://relay-dev.planasolutions.ai",
          PLANA_RELAY_URL: "https://relay-dev.planasolutions.ai",
          PLANA_ACCOUNT_WEBHOOK_SECRET: "whsec_dev_synthetic",
          RESEND_API_KEY: "re_dev_synthetic",
          AUTH_EMAIL_FROM: "Plana Dev <dev@planasolutions.ai>",
          AUTH_EMAIL_RECIPIENTS: "dev@planasolutions.ai",
          PLANA_PARENT_READER: "infisical_dev_parent",
          PLANA_PROVISION_CF_ACCOUNT_ID: "00000000000000000000000000000000",
          PLANA_PROVISION_CF_TOKEN: "cf_dev_provision_token",
          PLANA_PROVISION_INFISICAL_TOKEN: "infisical_dev_provision_token",
          PLANA_NEXT_ACCESS_CLIENT_ID: "cf_dev_access_client_id",
          PLANA_NEXT_ACCESS_CLIENT_SECRET: "cf_dev_access_client_secret",
          PLANA_POLICY_SIGNING_KEY: "dev_policy_signing_key",
          PLANA_PREVIEW_POLICY_SIGNING_KEY: "master_preview_policy_key",
          PLANA_POLICY_READ_TOKEN: "dev_policy_read_token",
          PLANA_AUTH_SETUP_TOKEN: "dev_auth_setup_token",
          PLANA_FILES_SIGNING_KEY: "dev_files_signing_key",
          PLANA_PREVIEW_SANDBOX_BACKUP_KEY: "master_preview_backup_key",
        }
      : {}),
  ...(providers === undefined ? {} : { PLANA_AI_GATEWAY_PROVIDERS: providers }),
});

it.effect(
  "PlanaPolicy compiles offline with every provider registered, stage-aware retention, preview isolation, and clean Worker bindings",
  () =>
    Effect.gen(function* () {
      for (const stage of ["prod", "dev", "pr-66"] as const) {
        for (const providers of [undefined, "anthropic", "none"] as const) {
          const label = `PlanaPolicy(${stage}, providers=${providers ?? "default"})`;
          const compiled = yield* withIsolatedEnv(
            policyEnvFor(stage, providers),
            policyStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, stage)),
          );

          yield* assertProvidersAndActions(compiled, label);
          assertDurableRetention(compiled, stage, label);

          assert.isTrue(
            Object.values(compiled.actions).some((action) => action.Type === "BetterAuth.Migrate"),
            `${label}: expected BetterAuth.Migrate action`,
          );

          const resources = Object.values(compiled.resources);
          assert.isFalse(
            resources.some((resource) => resource.Type.startsWith("AWS.")),
            `${label}: PlanaPolicy must stay free of AWS resources`,
          );
          const expectGateway = stage !== "pr-66" && providers !== "none";
          assert.equal(
            resources.some((resource) => resource.LogicalId === "PlanaAiGateway"),
            expectGateway,
            `${label}: PlanaAiGateway`,
          );
          assert.equal(
            resources.some((resource) => resource.LogicalId === "PlanaAiGatewayRunToken"),
            expectGateway,
            `${label}: PlanaAiGatewayRunToken must not be issued to previews by default`,
          );
          assert.equal(
            resources.some((resource) => resource.FQN.includes("PlanaAiGatewayAnthropicKey")),
            expectGateway,
            `${label}: Anthropic BYOK key`,
          );
          assert.equal(
            resources.some((resource) => resource.FQN.includes("PlanaAiGatewayAzureOpenAiKey")),
            stage !== "pr-66" && providers === undefined,
            `${label}: Azure OpenAI BYOK key`,
          );

          const releases = resources.find(
            (resource) => resource.LogicalId === "PlanaSandboxReleases",
          );
          const releasesProps = yield* decodeBucketProps(releases?.Props);
          assert.equal(
            releasesProps.forceDestroy === true,
            stage === "pr-66",
            `${label}: PlanaSandboxReleases forceDestroy must be preview-only`,
          );

          const worker = resources.find((resource) => resource.LogicalId === "PlanaPolicyApi");
          assert.isDefined(worker, `${label}: missing PlanaPolicyApi`);
          const workerProps = yield* decodeWorkerProps(worker?.Props);
          if (stage === "prod") {
            assert.equal(workerProps.name, "plana-policy-api");
            assert.equal(workerProps.domain, POLICY_PROD_DOMAIN, `${label}: prod domain`);
            assert.equal(workerProps.workersDev, false, `${label}: prod workersDev must be false`);
            assert.deepEqual(workerProps.routes, [
              {
                pattern: "dashboard.planasolutions.ai/api/plana-auth/*",
                zoneName: "planasolutions.ai",
              },
            ]);
          } else {
            assert.equal(workerProps.name, `plana-policy-api-${stage}`);
            assert.isUndefined(workerProps.domain, `${label}: non-prod must not claim prod domain`);
          }

          // Worker bindings must never capture raw provider API keys, AWS vars, or declarative Azure vars.
          const envKeys = Object.keys(workerProps.env ?? {});
          for (const forbidden of [
            "ANTHROPIC_API_KEY",
            "AZURE_OPENAI_API_KEY",
            "AZURE_OPENAI_RESOURCE_NAME",
            "AZURE_OPENAI_DEPLOYMENT_NAME",
          ]) {
            assert.notInclude(envKeys, forbidden, `${label}: Worker leaked ${forbidden}`);
          }
          if (stage === "pr-66") {
            for (const devOnly of [
              "PLANA_AUTH_BASE_URL",
              "PLANA_AUTH_AUDIENCE",
              "PLANA_RELAY_URL",
              "PLANA_ACCOUNT_WEBHOOK_SECRET",
              "RESEND_API_KEY",
              "PLANA_PARENT_READER",
              "PLANA_PROVISION_CF_TOKEN",
              "PLANA_PROVISION_INFISICAL_TOKEN",
              "PLANA_NEXT_ACCESS_CLIENT_ID",
              "PLANA_NEXT_ACCESS_CLIENT_SECRET",
              "PLANA_POLICY_SIGNING_KEY",
              "PLANA_PREVIEW_POLICY_SIGNING_KEY",
              "PLANA_POLICY_READ_TOKEN",
              "PLANA_AUTH_SETUP_TOKEN",
              "PLANA_FILES_SIGNING_KEY",
              "PLANA_SANDBOX_BACKUP_KEY",
              "PLANA_PREVIEW_SANDBOX_BACKUP_KEY",
            ]) {
              assert.notInclude(envKeys, devOnly, `${label}: preview leaked dev ${devOnly}`);
            }
          }
          assert.deepEqual(
            envKeys.filter((key) => key.startsWith("AWS_")),
            [],
            `${label}: Worker leaked AWS_* bindings`,
          );
        }
      }
    }),
);

it.effect(
  "PlanaSandboxWake compiles offline with provider coverage, private RPC worker, preview isolation, and stage-aware retention",
  () =>
    Effect.gen(function* () {
      for (const stage of ["prod", "dev", "pr-66"] as const) {
        const label = `PlanaSandboxWake(${stage})`;
        const compiled = yield* withIsolatedEnv(
          {
            DAYTONA_SANDBOX_WAKE_API_KEY: "daytona-synthetic-test",
            // Simulate dev Infisical config; pr-66 must ignore dev relay URL, backup key, dev Daytona key, cleanup key, and hosted app URL.
            ...(stage === "pr-66"
              ? {
                  DAYTONA_PREVIEW_SANDBOX_WAKE_API_KEY: "daytona-preview-runtime-synthetic",
                  DAYTONA_PREVIEW_CLEANUP_API_KEY: "daytona-preview-cleanup-synthetic",
                  PLANA_SANDBOX_PROVISIONING: "on",
                  T3CODE_RELAY_URL: "https://relay-dev.planasolutions.ai",
                  T3CODE_PREVIEW_RELAY_URL: "https://relay-pr-66.planasolutions.ai",
                  PLANA_SANDBOX_BACKUP_KEY: "dev_sandbox_backup_key",
                  PLANA_PREVIEW_SANDBOX_BACKUP_KEY: "master_preview_backup_key",
                  T3CODE_HOSTED_APP_URL: "https://dev.planasolutions.ai",
                }
              : {}),
          },
          sandboxWakeStack.pipe(
            Effect.provide(offlineServices),
            Effect.provideService(Stage, stage),
          ),
        );

        yield* assertProvidersAndActions(compiled, label);
        assertDurableRetention(compiled, stage, label);

        const backups = Object.values(compiled.resources).find(
          (resource) => resource.LogicalId === "PlanaSandboxBackups",
        );
        const backupsProps = yield* decodeBucketProps(backups?.Props);
        assert.equal(
          backupsProps.forceDestroy === true,
          stage === "pr-66",
          `${label}: PlanaSandboxBackups forceDestroy must be preview-only`,
        );

        const worker = Object.values(compiled.resources).find(
          (resource) => resource.LogicalId === "SandboxWake",
        );
        const workerProps = yield* decodeWorkerProps(worker?.Props);
        assert.equal(workerProps.workersDev, false, `${label}: SandboxWake must remain private`);
        if (stage === "pr-66") {
          const wakeEnv = Object.keys(workerProps.env ?? {});
          for (const devOnly of [
            "DAYTONA_SANDBOX_WAKE_API_KEY",
            "DAYTONA_PREVIEW_CLEANUP_API_KEY",
            "T3CODE_RELAY_URL",
            "PLANA_SANDBOX_BACKUP_KEY",
            "PLANA_PREVIEW_SANDBOX_BACKUP_KEY",
            "T3CODE_HOSTED_APP_URL",
          ]) {
            assert.notInclude(wakeEnv, devOnly, `${label}: preview SandboxWake leaked ${devOnly}`);
          }
          assert.include(
            wakeEnv,
            "DAYTONA_PREVIEW_SANDBOX_WAKE_API_KEY",
            `${label}: preview SandboxWake must bind its dedicated preview runtime Daytona key`,
          );
        }

        // Daytona images stay retained across replacements on all stages so active sandboxes never
        // break during image updates; PreviewSandboxSweep deletes stage-owned images on pr-<n> teardown.
        const image = Object.values(compiled.resources).find(
          (resource) => resource.LogicalId === "PlanaSandboxImage",
        );
        assert.equal(image?.RemovalPolicy, "retain", `${label}: PlanaSandboxImage policy`);
        const sweep = Object.values(compiled.resources).find(
          (resource) => resource.LogicalId === "PreviewSandboxSweep",
        );
        assert.equal(
          sweep !== undefined,
          stage === "pr-66",
          `${label}: PreviewSandboxSweep must exist on preview stages only`,
        );
      }
    }),
);

it.effect(
  "PlanaAiBedrock compiles offline with provider coverage and least-privilege Bedrock IAM",
  () =>
    Effect.gen(function* () {
      for (const stage of ["prod", "dev"] as const) {
        const label = `PlanaAiBedrock(${stage})`;
        const compiled = yield* withIsolatedEnv(
          {},
          aiBedrockStack.pipe(
            Effect.provide(Layer.merge(offlineServices, offlineAwsEnvironment)),
            Effect.provideService(Stage, stage),
          ),
        );

        yield* assertProvidersAndActions(compiled, label);

        const resources = Object.values(compiled.resources);
        const user = resources.find((resource) => resource.LogicalId === "BedrockUser");
        assert.isDefined(user, `${label}: missing BedrockUser`);
        const userProps = yield* decodeBedrockUserProps(user?.Props);
        assert.equal(userProps.path, "/plana/");
        const invokeStatement = userProps.inlinePolicies["bedrock-invoke"]?.Statement[0];
        assert.isDefined(invokeStatement);
        assert.deepEqual(invokeStatement?.Action, [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
          "bedrock:CountTokens",
        ]);
        assert.isFalse(
          invokeStatement?.Resource.includes("*"),
          `${label}: IAM policy must not use wildcard *`,
        );
        assert.isTrue(
          resources.some((resource) => resource.LogicalId === "BedrockAccessKey"),
          `${label}: missing BedrockAccessKey`,
        );
        assert.isTrue(
          resources.some((resource) => resource.FQN.includes("BedrockKey")),
          `${label}: missing BedrockKey`,
        );
      }
    }),
);

it.effect(
  "PlanaAiSpend compiles offline in prod with private cron worker, retained dataset, and non-prod guard",
  () =>
    Effect.gen(function* () {
      const compiled = yield* withIsolatedEnv(
        {
          AXIOM_ORG_ID: "plana-lpin",
          AI_SPEND_INGEST_TOKEN: "xaat-synthetic-test",
        },
        aiSpendStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, "prod")),
      );

      yield* assertProvidersAndActions(compiled, "PlanaAiSpend(prod)");
      assertDurableRetention(compiled, "prod", "PlanaAiSpend(prod)");

      const worker = Object.values(compiled.resources).find(
        (resource) => resource.LogicalId === "AiSpendWorker",
      );
      const workerProps = yield* decodeWorkerProps(worker?.Props);
      assert.equal(workerProps.workersDev, false, "AiSpendWorker must remain private");

      const devExit = yield* Effect.exit(
        withIsolatedEnv(
          {
            AXIOM_ORG_ID: "plana-lpin",
            AI_SPEND_INGEST_TOKEN: "xaat-synthetic-test",
          },
          aiSpendStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, "dev")),
        ),
      );
      assert.isTrue(Exit.isFailure(devExit), "PlanaAiSpend must reject non-prod stages");
    }),
);

it.effect(
  "PlanaCi compiles offline in prod, binds OIDC strictly to main deploy workflows, and rejects non-prod",
  () =>
    Effect.gen(function* () {
      const syntheticToken = JSON.stringify({ token: "x".repeat(40) });
      const ciFs = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (realFs) => ({
          ...realFs,
          readFileString: (path: string, encoding?: string) =>
            path.endsWith("/ci-reader.json") || path.endsWith("/ci-depot.json")
              ? Effect.succeed(syntheticToken)
              : realFs.readFileString(path, encoding),
        })),
      ).pipe(Layer.provide(NodeServices.layer));
      const ciServices = Layer.merge(offlineServices, ciFs);

      const compiled = yield* withIsolatedEnv(
        { DEPOT_ORG_ID: "org-synthetic-test" },
        ciStack.pipe(Effect.provide(ciServices), Effect.provideService(Stage, "prod")),
      );

      yield* assertProvidersAndActions(compiled, "PlanaCi(prod)");

      const identity = Object.values(compiled.resources).find(
        (resource) => resource.LogicalId === "DeployIdentity",
      );
      assert.isDefined(identity, "PlanaCi(prod): missing DeployIdentity");
      const identityProps = yield* decodeCiIdentityProps(identity?.Props);
      assert.equal(identityProps.oidcAuth.boundClaims.repository, "Plana-Solutions/t3-plana");
      assert.equal(identityProps.oidcAuth.boundClaims.ref, "refs/heads/main");
      assert.equal(identityProps.oidcAuth.boundClaims.event_name, "workflow_dispatch");
      assert.equal(
        identityProps.oidcAuth.boundClaims.workflow,
        ".depot/workflows/deploy.yml,.depot/workflows/deploy-web.yml",
      );

      const devExit = yield* Effect.exit(
        withIsolatedEnv(
          { DEPOT_ORG_ID: "org-synthetic-test" },
          ciStack.pipe(Effect.provide(ciServices), Effect.provideService(Stage, "dev")),
        ),
      );
      assert.isTrue(Exit.isFailure(devExit), "PlanaCi must reject non-prod stages");
    }),
);

it.effect(
  "every cross-stack .ref(...) across Plana stacks resolves to a real target resource",
  () =>
    Effect.gen(function* () {
      const policy = yield* withIsolatedEnv(
        policyEnvFor("prod"),
        policyStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, "prod")),
      );
      const sandboxWake = yield* withIsolatedEnv(
        { DAYTONA_SANDBOX_WAKE_API_KEY: "daytona-synthetic-test" },
        sandboxWakeStack.pipe(
          Effect.provide(offlineServices),
          Effect.provideService(Stage, "prod"),
        ),
      );
      const aiSpend = yield* withIsolatedEnv(
        { AXIOM_ORG_ID: "plana-lpin", AI_SPEND_INGEST_TOKEN: "xaat-synthetic-test" },
        aiSpendStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, "prod")),
      );
      const aiBedrock = yield* withIsolatedEnv(
        {},
        aiBedrockStack.pipe(
          Effect.provide(Layer.merge(offlineServices, offlineAwsEnvironment)),
          Effect.provideService(Stage, "prod"),
        ),
      );

      const stacksByName = new Map<string, CompiledStack>([
        [policy.name, policy],
        [sandboxWake.name, sandboxWake],
        [aiSpend.name, aiSpend],
        [aiBedrock.name, aiBedrock],
      ]);

      const verifiedRefs: Array<string> = [];
      for (const [sourceName, stack] of stacksByName) {
        for (const ref of stackCrossStackRefs(stack)) {
          const targetStack = stacksByName.get(ref.stack);
          assert.isDefined(
            targetStack,
            `${sourceName} references unknown stack '${ref.stack}' (resource '${ref.resourceId}')`,
          );
          const targetResource = targetStack?.resources[ref.resourceId];
          assert.isDefined(
            targetResource,
            `${sourceName} references missing resource '${ref.resourceId}' in stack '${ref.stack}'`,
          );
          if (ref.type !== undefined) {
            assert.equal(
              targetResource?.Type,
              ref.type,
              `${sourceName} ref '${ref.stack}/${ref.resourceId}' type mismatch`,
            );
          }
          verifiedRefs.push(`${sourceName}->${ref.stack}/${ref.resourceId}`);
        }
      }

      assert.deepEqual(verifiedRefs.toSorted(), [
        "PlanaAiBedrock->PlanaPolicy/PlanaAiGateway",
        "PlanaAiSpend->PlanaPolicy/PlanaAiGateway",
        "PlanaPolicy->PlanaSandboxWake/PlanaSandboxBackups",
      ]);
    }),
);

// Architecture fence: app and shared package code must never import cloud IaC under infra/.
const INFRA_IMPORT_PATTERN = /(?:from|import)\s*\(?\s*["'][^"']*(?:^|\/)infra\/[^"']*["']/u;

it.effect("application and shared packages do not import from infra/", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repoRoot = `${import.meta.dirname}/../../..`;
    const violations: Array<string> = [];

    const scanDir = (dir: string): Effect.Effect<void, PlatformError.PlatformError> =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(dir))) return;
        const entries = yield* fs.readDirectory(dir);
        for (const name of entries) {
          if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
          const full = `${dir}/${name}`;
          const info = yield* fs.stat(full);
          if (info.type === "Directory") {
            yield* scanDir(full);
          } else if (
            info.type === "File" &&
            /\.(?:ts|tsx|mts|cts)$/u.test(name) &&
            !/\.test\./u.test(name)
          ) {
            const content = yield* fs.readFileString(full);
            if (INFRA_IMPORT_PATTERN.test(content)) {
              violations.push(full.slice(repoRoot.length + 1));
            }
          }
        }
      });

    for (const root of ["apps", "packages"]) {
      const rootPath = `${repoRoot}/${root}`;
      if (!(yield* fs.exists(rootPath))) continue;
      for (const workspace of yield* fs.readDirectory(rootPath)) {
        yield* scanDir(`${rootPath}/${workspace}/src`);
      }
    }

    assert.deepEqual(violations, [], "apps/* and packages/* must never import from infra/");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "PlanaPolicy honors PLANA_SKIP_PROMPT_FETCH=1 on prod so Braintrust outages never block recovery",
  () =>
    Effect.gen(function* () {
      const id = "3e7dc540-4149-4dbb-8c2c-b0e42d75f563";
      const projectId = "e35b8363-e865-4c94-b9e3-e448aee07e83";
      const baseProdEnv = {
        ...policyEnvFor("prod"),
        BRAINTRUST_API_KEY: "test-bt-key",
        BRAINTRUST_TRACE_TOKEN: "test-writer",
        BRAINTRUST_PROJECT_ID: projectId,
        BRAINTRUST_PROMPTS: JSON.stringify({ claudeAgent: [{ id, version: "1" }] }),
      };
      const requests: string[] = [];
      const compile = policyStack.pipe(
        Effect.provide(Layer.mergeAll(offlineServices, Layer.succeed(Stage, "prod"))),
        Effect.provideService(FetchHttpClient.Fetch, async (input) => {
          requests.push(new Request(input).url);
          return Response.json({
            id,
            _xact_id: "1",
            project_id: projectId,
            org_id: id,
            log_id: "p",
            slug: "default",
            name: "Default",
            prompt_data: { prompt: { type: "completion", content: "Test instructions" } },
          });
        }),
      );

      const recovery = yield* withIsolatedEnv(
        { ...baseProdEnv, PLANA_SKIP_PROMPT_FETCH: "1" },
        compile,
      );
      assert.isDefined(recovery.resources.PlanaPolicyApi);
      assert.isEmpty(requests);

      const normal = yield* withIsolatedEnv(baseProdEnv, compile);
      assert.isDefined(normal.resources.PlanaPolicyApi);
      assert.lengthOf(requests, 1);
      assert.include(requests[0]!, id);
    }),
);
