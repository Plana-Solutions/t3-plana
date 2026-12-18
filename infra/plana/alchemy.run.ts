// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Secrets from "alchemy/Secrets";
import { sha256 } from "alchemy/Util/sha256";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as PlanaAiGateway from "./src/aiGateway.ts";
import { BraintrustPromptSecrets } from "./src/braintrustDeployment.ts";
import { companyFileBuckets, orgPrefix } from "./src/projectFiles.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";
import { assertValidStageName } from "./src/stagePolicy.ts";
import * as SandboxReleases from "./src/sandboxReleases.ts";
import * as PolicyWorker from "./src/worker.ts";

export default Alchemy.Stack(
  "PlanaPolicy",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Infisical.providers()),
    state: Cloudflare.state(),
    // Rank ProcessEnv before BraintrustPromptSecrets so PLANA_SKIP_PROMPT_FETCH=1 is visible
    // during emergency rollback, drift, lease acquisition, and teardown, and again after so
    // explicit shell overrides still take precedence over resolved prompt output.
    secrets: [
      ...planaStackSecrets("/", "/braintrust"),
      Secrets.ProcessEnv(),
      BraintrustPromptSecrets,
      Secrets.ProcessEnv(),
    ],
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    assertValidStageName(stage);
    const enabledProviders = yield* PlanaAiGateway.EnabledAiGatewayProviders;
    const aiGateway =
      enabledProviders.length > 0 ? yield* PlanaAiGateway.PlanaAiGateway : undefined;
    if (enabledProviders.includes("anthropic")) {
      yield* PlanaAiGateway.PlanaAiGatewayAnthropicKey;
    }
    const azureEnabled = enabledProviders.includes("azure-openai");
    if (azureEnabled) {
      yield* PlanaAiGateway.PlanaAiGatewayAzureOpenAiKey;
    }
    const companies = yield* companyFileBuckets;
    for (const { id, orgId, bucket } of companies) {
      const reader = yield* Cloudflare.ApiToken.AccountApiToken(`CompanyReader${id}`, {
        policies: [
          Output.all(bucket.accountId, bucket.jurisdiction, bucket.bucketName).pipe(
            Output.map(([account, jurisdiction, name]) => ({
              effect: "allow" as const,
              permissionGroups: ["Workers R2 Storage Bucket Item Read" as const],
              resources: {
                [`com.cloudflare.edge.r2.bucket.${account}_${jurisdiction}_${name}`]: "*",
              },
            })),
          ),
        ],
      });
      yield* Infisical.Secret(`CompanySettings${id}`, {
        project: "44700023-a45c-40a7-9f95-2ca69713cce2",
        environment: stage,
        path: "/executor-files",
        name: `R2_${id.toUpperCase()}`,
        value: Output.all(bucket.accountId, bucket.bucketName, reader.tokenId, reader.value).pipe(
          Output.mapEffect(([account, name, key, value]) =>
            sha256(Redacted.value(value)).pipe(
              Effect.map((secret) =>
                Redacted.make(
                  JSON.stringify({
                    R2_ENDPOINT: `https://${account}.eu.r2.cloudflarestorage.com`,
                    R2_BUCKET: name,
                    R2_ORG_PREFIX: orgPrefix(orgId),
                    R2_ACCESS_KEY_ID: key,
                    R2_SECRET_ACCESS_KEY: secret,
                  }),
                ),
              ),
            ),
          ),
        ),
      });
    }
    const api = yield* PolicyWorker.PolicyApi;

    return {
      ...(aiGateway === undefined ? {} : { aiGatewayId: aiGateway.gatewayId }),
      ...(azureEnabled
        ? {
            azureOpenAiResource: PlanaAiGateway.PLANA_AZURE_OPENAI.resourceName,
            azureOpenAiDeployment: PlanaAiGateway.PLANA_AZURE_OPENAI.deploymentName,
          }
        : {}),
      aiGatewayProviders: enabledProviders,
      companyBuckets: Object.fromEntries(
        companies.map(({ orgId, bucket }) => [orgId, bucket.bucketName]),
      ),
      sandboxReleaseBucket: (yield* SandboxReleases.bucket).bucketName,
      workerName: api.workerName,
      url: api.url,
    };
  }).pipe(Effect.provide(PolicyWorker.layer)),
);
