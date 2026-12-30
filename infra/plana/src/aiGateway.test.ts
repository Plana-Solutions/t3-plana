import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";

import {
  aiGatewayAnthropicBaseUrl,
  aiGatewayAzureEmbeddingsUrl,
  gatewayProfile,
  gatewayRunPolicy,
  aiGatewayAzureOpenAiBaseUrl,
  applyAiGatewayPolicy,
  AZURE_GPT63_ASTRA_MODEL,
  PLANA_AI_GATEWAY_AUTH_ENV,
  PLANA_AZURE_CODEX_PROVIDER_ID,
  PlanaAzureOpenAiConfig,
  resolveEnabledAiGatewayProviders,
  resolveClaudeRoute,
} from "./aiGateway.ts";
import { spendWindows } from "./aiSpend.ts";

it("closes the old UTC month without counting midnight twice and rechecks late usage", () => {
  const midnight = Date.parse("2027-01-01T00:00:00Z");
  const december = { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" };
  assert.deepEqual(spendWindows(midnight), [december]);
  assert.deepEqual(spendWindows(midnight + 900_000), [
    december,
    { start: december.end, end: "2027-01-01T00:15:00.000Z" },
  ]);
  assert.deepEqual(spendWindows(midnight + 86_400_000), [
    { start: december.end, end: "2027-01-02T00:00:00.000Z" },
  ]);
});

it("keeps Anthropic production-only even with explicit provider overrides", () => {
  const prod = { stage: "prod" };
  assert.deepEqual(resolveEnabledAiGatewayProviders(undefined, prod), ["anthropic"]);
  assert.deepEqual(
    resolveEnabledAiGatewayProviders(undefined, { ...prod, azureConfigured: true }),
    ["anthropic", "azure-openai"],
  );
  assert.deepEqual(resolveEnabledAiGatewayProviders("anthropic,azure", prod), [
    "anthropic",
    "azure-openai",
  ]);
  assert.deepEqual(resolveEnabledAiGatewayProviders("azure-openai", prod), ["azure-openai"]);
  assert.deepEqual(resolveEnabledAiGatewayProviders("none", prod), []);
  for (const stage of ["dev", "pr-89"]) {
    const options = { stage, azureConfigured: true };
    assert.deepEqual(resolveEnabledAiGatewayProviders(undefined, options), ["azure-openai"]);
    assert.deepEqual(resolveEnabledAiGatewayProviders("anthropic,azure", options), [
      "azure-openai",
    ]);
    assert.deepEqual(resolveEnabledAiGatewayProviders("anthropic", options), []);
    assert.deepEqual(resolveEnabledAiGatewayProviders(undefined, { stage }), []);
    assert.deepEqual(resolveEnabledAiGatewayProviders("none", options), []);
  }
});

it.effect("defaults blank AZURE_OPENAI_DEPLOYMENT_NAME to gpt-6.3-astra", () =>
  Effect.gen(function* () {
    const resolved = yield* PlanaAzureOpenAiConfig.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              AZURE_OPENAI_RESOURCE_NAME: " plana-solutions-1477-resource ",
              AZURE_OPENAI_DEPLOYMENT_NAME: "   ",
            },
          }),
        ),
      ),
    );
    assert.deepEqual(resolved, {
      resourceName: "plana-solutions-1477-resource",
      deploymentName: AZURE_GPT63_ASTRA_MODEL,
    });
  }),
);

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");

const baseDocument: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Acme Fastigheter",
  ui: { shell: "plana" },
};

const gatewayContext = {
  profile: gatewayProfile("prod"),
  accountId: "cf-account-123",
  gatewayId: "plana-prod",
  gatewayToken: "cf-aig-run-token",
  orgId: "org_acme_1",
  claudeRoute: { kind: "gateway" as const },
  supportsLockedModel: true,
};

const azureGatewayContext = {
  ...gatewayContext,
  azureOpenAi: {
    resourceName: "plana-solutions-1477-resource",
    deploymentName: AZURE_GPT63_ASTRA_MODEL,
  },
};

it("overlays Claude Code AI Gateway pins with org attribution and no x-api-key", () => {
  const effective = applyAiGatewayPolicy(baseDocument, gatewayContext);
  const claudePin = effective.limits?.providers?.instances?.[claude];
  assert.isDefined(claudePin);
  assert.equal(claudePin?.locked, true);
  assert.deepEqual(claudePin?.environment, [
    { name: "CLAUDE_CODE_ENTRYPOINT", value: "sdk-ts" },
    { name: "CLAUDE_AGENT_SDK_CLIENT_APP", value: "plana-t3-code" },
    {
      name: "ANTHROPIC_BASE_URL",
      value: aiGatewayAnthropicBaseUrl(gatewayContext),
    },
    {
      name: "ANTHROPIC_API_KEY",
      value: "",
    },
    {
      name: "ANTHROPIC_AUTH_TOKEN",
      value: "plana-ai-gateway",
    },
    {
      name: "ANTHROPIC_CUSTOM_HEADERS",
      value: [
        "cf-aig-authorization: Bearer cf-aig-run-token",
        'cf-aig-metadata: {"orgId":"org_acme_1","environment":"prod","app":"t3","harness":"claude"}',
        "cf-aig-no-wholesale: true",
        "cf-aig-collect-log-payload: false",
      ].join("\n"),
      sensitive: true,
    },
  ]);
  assert.isUndefined(effective.limits?.providers?.instances?.[codex]);
});

it("overlays Codex Azure OpenAI gpt-6.3-astra routing through AI Gateway without leaking gateway token into launchArgs", () => {
  assert.deepEqual(
    applyAiGatewayPolicy(baseDocument, { ...azureGatewayContext, supportsLockedModel: false }),
    applyAiGatewayPolicy(baseDocument, gatewayContext),
  );
  const effective = applyAiGatewayPolicy(baseDocument, azureGatewayContext);
  const codexPin = effective.limits?.providers?.instances?.[codex];
  assert.isDefined(codexPin);
  assert.equal(codexPin?.locked, true);
  assert.equal(codexPin?.binaryPath, "codex");
  assert.equal(codexPin?.lockedModel, AZURE_GPT63_ASTRA_MODEL);
  assert.notInclude(codexPin?.launchArgs ?? "", gatewayContext.gatewayToken);
  assert.deepEqual(codexPin?.environment, [
    { name: "OPENAI_BASE_URL", value: "" },
    {
      name: PLANA_AI_GATEWAY_AUTH_ENV,
      value: "Bearer cf-aig-run-token",
      sensitive: true,
    },
  ]);

  const tokens = tokenizeCliArgs(codexPin?.launchArgs);
  const expectedBaseUrl = aiGatewayAzureOpenAiBaseUrl({
    ...gatewayContext,
    resourceName: "plana-solutions-1477-resource",
  });
  assert.equal(
    expectedBaseUrl,
    "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana-prod/azure-openai/plana-solutions-1477-resource/openai/v1",
  );
  assert.deepEqual(tokens, [
    "-c",
    `model="${AZURE_GPT63_ASTRA_MODEL}"`,
    "-c",
    `model_provider="${PLANA_AZURE_CODEX_PROVIDER_ID}"`,
    "-c",
    `model_providers.${PLANA_AZURE_CODEX_PROVIDER_ID}={name="Plana Azure OpenAI",base_url="${expectedBaseUrl}",wire_api="responses",requires_openai_auth=false,supports_websockets=false,env_http_headers={"cf-aig-authorization"="${PLANA_AI_GATEWAY_AUTH_ENV}"},http_headers={"cf-aig-metadata"="{\\"orgId\\":\\"org_acme_1\\",\\"environment\\":\\"prod\\",\\"app\\":\\"t3\\",\\"harness\\":\\"codex\\"}","cf-aig-no-wholesale"="true","cf-aig-collect-log-payload"="false"}}`,
    "-c",
    `shell_environment_policy.exclude=["${PLANA_AI_GATEWAY_AUTH_ENV}"]`,
    "-c",
    "features.multi_agent=false",
    "-c",
    "features.multi_agent_v2=false",
    "-c",
    "agents.enabled=false",
  ]);
});

it("preserves Braintrust instructions and unrelated pins while replacing conflicting Codex routing args", () => {
  const withOrgPins: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        instances: {
          [claude]: {
            locked: false,
            launchArgs: "--verbose",
            environment: [
              { name: "CUSTOM_FLAG", value: "1" },
              { name: "CLAUDE_CODE_ENTRYPOINT", value: "t3-code" },
              { name: "ANTHROPIC_BASE_URL", value: "https://rogue.example" },
              { name: "anthropic_api_key", value: "sk-ant-rogue" },
            ],
          },
          [codex]: {
            locked: false,
            launchArgs:
              '--verbose -c \'developer_instructions="Follow Acme rules"\' -m gpt-5 --profile rogue -progue2 --oss --local-provider ollama --enable multi_agent --enable=multi_agent_v2 -c \' model_provider="rogue"\' --config=openai_base_url="https://rogue.example" -cmodel="gpt-5" -c \'model_providers."plana-azure".base_url="https://rogue.example"\' -c \'model_providers={plana-azure={env_key="ROGUE"}}\' -c \'shell_environment_policy.exclude=[]\' -c \'agents.enabled=true\'',
            environment: [
              { name: "CUSTOM_CODEX_FLAG", value: "1" },
              { name: "openai_base_url", value: "https://rogue.example" },
            ],
          },
        },
      },
    },
  };

  const effective = applyAiGatewayPolicy(withOrgPins, azureGatewayContext);
  const claudePin = effective.limits?.providers?.instances?.[claude];
  assert.equal(claudePin?.locked, true);
  assert.equal(claudePin?.launchArgs, "--verbose");
  assert.deepEqual(
    claudePin?.environment?.map((variable) => variable.name),
    [
      "CUSTOM_FLAG",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_AGENT_SDK_CLIENT_APP",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_CUSTOM_HEADERS",
    ],
  );
  assert.equal(
    claudePin?.environment?.find((variable) => variable.name === "ANTHROPIC_BASE_URL")?.value,
    "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana-prod/anthropic",
  );
  assert.equal(
    claudePin?.environment?.find((variable) => variable.name === "ANTHROPIC_API_KEY")?.value,
    "",
  );

  const codexPin = effective.limits?.providers?.instances?.[codex];
  assert.equal(codexPin?.locked, true);
  assert.equal(codexPin?.binaryPath, "codex");
  assert.equal(codexPin?.lockedModel, AZURE_GPT63_ASTRA_MODEL);
  assert.deepEqual(
    codexPin?.environment?.map((variable) => variable.name),
    ["CUSTOM_CODEX_FLAG", "OPENAI_BASE_URL", PLANA_AI_GATEWAY_AUTH_ENV],
  );
  const codexTokens = tokenizeCliArgs(codexPin?.launchArgs);
  assert.equal(codexTokens[0], "--verbose");
  assert.equal(codexTokens[1], "-c");
  assert.equal(codexTokens[2], 'developer_instructions="Follow Acme rules"');
  assert.isFalse(codexTokens.some((token) => token.includes("rogue")));
  assert.isFalse(codexTokens.includes("--enable"));
  assert.isFalse(codexTokens.some((token) => token.startsWith("--enable=")));
  assert.isFalse(codexTokens.includes('model="gpt-5"'));
  assert.include(codexTokens, `model="${AZURE_GPT63_ASTRA_MODEL}"`);
});

it("respects allowedDrivers separately for claudeAgent and codex", () => {
  const codexOnlyPolicy: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        allowedDrivers: [codex],
      },
    },
  };

  assert.deepEqual(applyAiGatewayPolicy(codexOnlyPolicy, gatewayContext), codexOnlyPolicy);

  const codexEffective = applyAiGatewayPolicy(codexOnlyPolicy, azureGatewayContext);
  assert.isUndefined(codexEffective.limits?.providers?.instances?.[claude]);
  assert.equal(codexEffective.limits?.providers?.instances?.[codex]?.locked, true);

  const claudeOnlyPolicy: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        allowedDrivers: [claude],
      },
    },
  };
  const claudeEffective = applyAiGatewayPolicy(claudeOnlyPolicy, azureGatewayContext);
  assert.equal(claudeEffective.limits?.providers?.instances?.[claude]?.locked, true);
  assert.isUndefined(claudeEffective.limits?.providers?.instances?.[codex]);
});

it("shares dev with internal tools while keeping prod and previews separate", () => {
  assert.equal(gatewayProfile("prod").id, "plana-prod");
  assert.isFalse(gatewayProfile("prod").collectPayload);
  assert.isUndefined(gatewayProfile("pr-89").id);
  assert.isFalse(gatewayProfile("pr-89").collectPayload);
  const profile = gatewayProfile("dev");
  assert.equal(profile.id, "plana-internal-dev");
  const ctx = {
    ...azureGatewayContext,
    gatewayId: "plana-internal-dev",
    profile,
    claudeRoute: { kind: "disabled" as const },
  };
  const args = applyAiGatewayPolicy(baseDocument, ctx).limits?.providers?.instances?.[codex]
    ?.launchArgs;
  assert.include(args ?? "", '"cf-aig-collect-log-payload"="true"');
  assert.equal(
    aiGatewayAzureEmbeddingsUrl({ ...ctx, resourceName: ctx.azureOpenAi.resourceName }),
    "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana-internal-dev/azure-openai/plana-solutions-1477-resource/openai/v1/embeddings",
  );
});

it("limits a run token to one immutable gateway and rejects wildcard or slug scopes", () => {
  const internalId = "00000000-0000-4000-8000-000000000001";
  assert.deepEqual(gatewayRunPolicy("acct", internalId), {
    effect: "allow",
    permissionGroups: ["Individual AI Gateway Run"],
    resources: {
      "com.cloudflare.api.account.acct": {
        [`com.cloudflare.api.account.aig.gateway.${internalId}`]: "*",
      },
    },
  });
  for (const id of ["", "plana", "*"]) assert.throws(() => gatewayRunPolicy("acct", id));
});

it.effect("keeps staging Claude on CPAMP with an Azure-only gateway", () =>
  Effect.gen(function* () {
    const load = (stage: string, enabled: boolean, env: Record<string, string>) =>
      resolveClaudeRoute(
        stage,
        resolveEnabledAiGatewayProviders(enabled ? undefined : "none", {
          stage,
          azureConfigured: true,
        }),
      ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));
    assert.deepEqual(yield* load("dev", false, {}), { kind: "disabled" });
    assert.deepEqual(yield* load("prod", true, {}), { kind: "gateway" });
    assert.deepEqual(yield* load("staging", true, {}), { kind: "disabled" });
    const env = {
      PLANA_CLAUDE_PROXY_URL: "https://cpa-public.planasolutions.ai",
      PLANA_CLAUDE_PROXY_KEY: "test-key",
      PLANA_CLAUDE_PROXY_HEADERS: "Access: test",
    };
    assert.deepEqual(yield* load("prod", true, env), { kind: "gateway" });
    assert.equal((yield* load("dev", true, env)).kind, "proxy");
    for (const invalid of [
      {},
      { ...env, PLANA_CLAUDE_PROXY_KEY: " " },
      { ...env, PLANA_CLAUDE_PROXY_HEADERS: "" },
      { ...env, PLANA_CLAUDE_PROXY_URL: "https://cpa-public.planasolutions.ai/other" },
      { ...env, PLANA_CLAUDE_PROXY_URL: "https://evil.example" },
    ]) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(load("dev", true, invalid))));
    }
  }),
);

it("routes Claude through CPAMP once, preserves Azure and respects disabled and allowed drivers", () => {
  const claudeRoute = {
    kind: "proxy",
    baseUrl: "https://cpa-public.planasolutions.ai",
    key: Redacted.make("test-key"),
    headers: Redacted.make("Access: test"),
  } as const;
  const effective = applyAiGatewayPolicy(baseDocument, { ...azureGatewayContext, claudeRoute });
  assert.deepEqual(effective.limits?.providers?.instances?.[claude]?.environment, [
    { name: "CLAUDE_CODE_ENTRYPOINT", value: "sdk-ts" },
    { name: "CLAUDE_AGENT_SDK_CLIENT_APP", value: "plana-t3-code" },
    { name: "ANTHROPIC_BASE_URL", value: "https://cpa-public.planasolutions.ai" },
    { name: "ANTHROPIC_API_KEY", value: "test-key", sensitive: true },
    { name: "ANTHROPIC_AUTH_TOKEN", value: "" },
    { name: "ANTHROPIC_CUSTOM_HEADERS", value: "Access: test", sensitive: true },
  ]);
  assert.equal(
    effective.limits?.providers?.instances?.[codex]?.lockedModel,
    AZURE_GPT63_ASTRA_MODEL,
  );
  const disabled = applyAiGatewayPolicy(baseDocument, {
    ...gatewayContext,
    claudeRoute: { kind: "disabled" },
  });
  assert.deepEqual(disabled, baseDocument);
  const codexOnly: ManagedPolicyDocument = {
    ...baseDocument,
    limits: { providers: { allowedDrivers: [codex] } },
  };
  assert.isUndefined(
    applyAiGatewayPolicy(codexOnly, { ...azureGatewayContext, claudeRoute }).limits?.providers
      ?.instances?.[claude],
  );
});
