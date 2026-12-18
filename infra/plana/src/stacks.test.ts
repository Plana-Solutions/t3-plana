import * as AWS from "@alchemy.run/aws";
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { AuthProviders, Stage } from "alchemy";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { SuppressMissingProviderConfig } from "alchemy/Auth/Profile";
import { tryFindProviderRegistrationByType } from "alchemy/Provider";
import type { CompiledStack } from "alchemy/Stack";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import aiBedrockStack from "../aiBedrock.run.ts";
import aiSpendStack from "../aiSpend.run.ts";
import policyStack from "../alchemy.run.ts";
import sandboxWakeStack from "../sandboxWake.run.ts";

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

const assertDurableRetention = (compiled: CompiledStack, stage: "prod" | "dev", label: string) => {
  const durable = Object.values(compiled.resources).filter((resource) =>
    DURABLE_RESOURCE_TYPES.has(resource.Type),
  );
  assert.isAbove(durable.length, 0, `${label}: expected durable resources`);
  for (const resource of durable) {
    const expected =
      stage !== "prod"
        ? "destroy"
        : resource.LogicalId.startsWith("CompanyFiles")
          ? "protect"
          : "retain";
    assert.equal(
      resource.RemovalPolicy,
      expected,
      `${label}: ${resource.Type}:${resource.FQN} RemovalPolicy`,
    );
  }
};

const decodePolicyWorkerProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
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

it.effect(
  "PlanaPolicy compiles offline with every provider registered, stage-aware retention, and clean Worker env bindings",
  () =>
    Effect.gen(function* () {
      for (const stage of ["prod", "dev"] as const) {
        for (const providers of [undefined, "anthropic", "none"] as const) {
          const env: Record<string, string> = {
            ANTHROPIC_API_KEY: "sk-ant-synthetic-test",
            AZURE_OPENAI_API_KEY: "azure-synthetic-test",
            PLANA_FILE_ORGS: JSON.stringify(["org_acme"]),
            ...(stage === "prod"
              ? {
                  PLANA_AUTH_BASE_URL: "https://dashboard.planasolutions.ai",
                  PLANA_AUTH_AUDIENCE: "https://relay.planasolutions.ai",
                  RESEND_API_KEY: "re_synthetic_test",
                  AUTH_EMAIL_FROM: "Plana <auth@planasolutions.ai>",
                }
              : {}),
            ...(providers === undefined ? {} : { PLANA_AI_GATEWAY_PROVIDERS: providers }),
          };
          const label = `PlanaPolicy(${stage}, providers=${providers ?? "default"})`;
          const compiled = yield* withIsolatedEnv(
            env,
            policyStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, stage)),
          );

          yield* assertProvidersAndActions(compiled, label);
          assertDurableRetention(compiled, stage, label);

          assert.isTrue(
            Object.values(compiled.actions).some((action) => action.Type === "BetterAuth.Migrate"),
            `${label}: expected BetterAuth.Migrate action`,
          );

          const resources = Object.values(compiled.resources);
          assert.equal(
            resources.some((resource) => resource.LogicalId === "PlanaAiGateway"),
            providers !== "none",
            `${label}: PlanaAiGateway`,
          );
          assert.equal(
            resources.some((resource) => resource.FQN.includes("PlanaAiGatewayAnthropicKey")),
            providers !== "none",
            `${label}: Anthropic BYOK key`,
          );
          assert.equal(
            resources.some((resource) => resource.FQN.includes("PlanaAiGatewayAzureOpenAiKey")),
            providers === undefined,
            `${label}: Azure OpenAI BYOK key`,
          );

          // Worker bindings must never capture raw provider API keys, AWS vars, or declarative Azure vars.
          const worker = resources.find((resource) => resource.LogicalId === "PlanaPolicyApi");
          assert.isDefined(worker, `${label}: missing PlanaPolicyApi`);
          const workerProps = yield* decodePolicyWorkerProps(worker?.Props);
          const envKeys = Object.keys(workerProps.env ?? {});
          for (const forbidden of [
            "ANTHROPIC_API_KEY",
            "AZURE_OPENAI_API_KEY",
            "AZURE_OPENAI_RESOURCE_NAME",
            "AZURE_OPENAI_DEPLOYMENT_NAME",
          ]) {
            assert.notInclude(envKeys, forbidden, `${label}: Worker leaked ${forbidden}`);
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
  "PlanaSandboxWake compiles offline with provider coverage and stage-aware bucket retention",
  () =>
    Effect.gen(function* () {
      for (const stage of ["prod", "dev"] as const) {
        const label = `PlanaSandboxWake(${stage})`;
        const compiled = yield* withIsolatedEnv(
          { DAYTONA_SANDBOX_WAKE_API_KEY: "daytona-synthetic-test" },
          sandboxWakeStack.pipe(
            Effect.provide(offlineServices),
            Effect.provideService(Stage, stage),
          ),
        );

        yield* assertProvidersAndActions(compiled, label);
        assertDurableRetention(compiled, stage, label);

        // Daytona refuses to delete images still referenced by running sandboxes in any stage.
        const image = Object.values(compiled.resources).find(
          (resource) => resource.LogicalId === "PlanaSandboxImage",
        );
        assert.equal(image?.RemovalPolicy, "retain", `${label}: PlanaSandboxImage policy`);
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
  "PlanaAiSpend compiles offline in prod with retained dataset and rejects non-prod stages",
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
