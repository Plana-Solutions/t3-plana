import * as Cloudflare from "@alchemy.run/cloudflare";
import { getAiGateway } from "@distilled.cloud/cloudflare/ai-gateway";
import {
  ProviderDriverKind,
  TrimmedNonEmptyString,
  type ManagedPolicyDocument,
  type ManagedProviderInstance,
} from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const MANAGED_AI_GATEWAY_PROVIDERS = ["anthropic", "azure-openai"] as const;
export type ManagedAiGatewayProvider = (typeof MANAGED_AI_GATEWAY_PROVIDERS)[number];

const AI_GATEWAY_PROVIDER_ALIASES: Readonly<Record<string, ManagedAiGatewayProvider>> = {
  azure: "azure-openai",
};

export interface ResolveAiGatewayProvidersOptions {
  readonly azureConfigured?: boolean;
}

export const resolveEnabledAiGatewayProviders = (
  raw: string | undefined,
  options?: ResolveAiGatewayProvidersOptions,
): ReadonlyArray<ManagedAiGatewayProvider> => {
  if (!raw?.trim()) {
    return options?.azureConfigured ? MANAGED_AI_GATEWAY_PROVIDERS : ["anthropic"];
  }
  const tokens = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.includes("none")) return [];
  const normalized = new Set(tokens.map((token) => AI_GATEWAY_PROVIDER_ALIASES[token] ?? token));
  return MANAGED_AI_GATEWAY_PROVIDERS.filter((provider) => normalized.has(provider));
};

export const EnabledAiGatewayProviders = Config.all({
  raw: Config.option(Config.String("PLANA_AI_GATEWAY_PROVIDERS")),
  azureResourceName: Config.option(Config.String("AZURE_OPENAI_RESOURCE_NAME")),
}).pipe(
  Config.map(({ raw, azureResourceName }) =>
    resolveEnabledAiGatewayProviders(Option.getOrUndefined(raw), {
      azureConfigured: Option.isSome(
        Option.filter(azureResourceName, (value) => value.trim().length > 0),
      ),
    }),
  ),
);

export const AZURE_GPT63_ASTRA_MODEL = "gpt-6.3-astra";
export const PLANA_AZURE_CODEX_PROVIDER_ID = "plana-azure";
export const PLANA_AI_GATEWAY_AUTH_ENV = "PLANA_AI_GATEWAY_AUTHORIZATION";

export interface AzureOpenAiGatewayContext {
  readonly resourceName: string;
  readonly deploymentName: string;
}

export const gatewayProfile = (stage: string) => ({
  stage,
  // Preserve generated IDs for preview stacks. They must never attach to a shared gateway.
  id: stage === "prod" ? "plana-prod" : stage === "dev" ? "plana-internal-dev" : undefined,
  legacyId: stage === "prod" ? "plana" : stage === "dev" ? "plana-dev" : undefined,
  collectPayload: stage === "dev",
});

export interface AiGatewayRuntimeContext {
  readonly profile: ReturnType<typeof gatewayProfile>;
  readonly accountId: string;
  readonly gatewayId: string;
  readonly gatewayToken: string;
  readonly orgId: string;
  readonly anthropic: boolean;
  readonly supportsLockedModel: boolean;
  readonly azureOpenAi?: AzureOpenAiGatewayContext;
}

export const PlanaAzureOpenAiConfig = Config.all({
  resourceName: Config.schema(TrimmedNonEmptyString, "AZURE_OPENAI_RESOURCE_NAME"),
  deploymentName: Config.option(Config.String("AZURE_OPENAI_DEPLOYMENT_NAME")).pipe(
    Config.map((raw) => Option.getOrUndefined(raw)?.trim() || AZURE_GPT63_ASTRA_MODEL),
  ),
});

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

export const aiGatewayAnthropicBaseUrl = (
  ctx: Pick<AiGatewayRuntimeContext, "accountId" | "gatewayId">,
): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(ctx.accountId)}/${encodeURIComponent(ctx.gatewayId)}/anthropic`;

/**
 * Cloudflare AI Gateway route for Azure OpenAI's v1 Responses API
 * (`.../azure-openai/{resource}/openai/v1/responses`).
 */
export const aiGatewayAzureOpenAiBaseUrl = (
  ctx: Pick<AiGatewayRuntimeContext, "accountId" | "gatewayId"> &
    Pick<AzureOpenAiGatewayContext, "resourceName">,
): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(ctx.accountId)}/${encodeURIComponent(ctx.gatewayId)}/azure-openai/${encodeURIComponent(ctx.resourceName)}/openai/v1`;

export const aiGatewayAzureEmbeddingsUrl = (
  ctx: Parameters<typeof aiGatewayAzureOpenAiBaseUrl>[0],
): string => aiGatewayAzureOpenAiBaseUrl(ctx) + "/embeddings";

const gatewayHeaders = (
  { orgId, profile }: AiGatewayRuntimeContext,
  harness: "claude" | "codex",
) => ({
  "cf-aig-metadata": JSON.stringify({ orgId, environment: profile.stage, app: "t3", harness }),
  "cf-aig-no-wholesale": "true",
  "cf-aig-collect-log-payload": String(profile.collectPayload),
});

const quoteCli = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
const formatCliToken = (token: string) =>
  /^[A-Za-z0-9_./:@%+=,-]+$/.test(token) ? token : quoteCli(token);

const CODEX_GATEWAY_CONFIG_KEY =
  /^\s*(?:model|model_provider|profile|openai_base_url|model_providers(?:\.(?:plana-azure|"plana-azure"|'plana-azure')(?:\.[^=\s]+)?)?|shell_environment_policy(?:\.exclude)?|features\.multi_agent(?:_v2)?|agents\.enabled)\s*=/;

const CODEX_CONFLICTING_VALUE_FLAGS = new Set([
  "-m",
  "--model",
  "-p",
  "--profile",
  "--local-provider",
]);
const CODEX_CONFLICTING_VALUE_PREFIXES = [
  "-m=",
  "--model=",
  "-p=",
  "--profile=",
  "--local-provider=",
];

const isConflictingFeatureFlagValue = (value: string) => value.trim().startsWith("multi_agent");

const stripConflictingCodexArgs = (launchArgs: string | undefined): Array<string> => {
  const tokens = tokenizeCliArgs(launchArgs);
  const kept: Array<string> = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--oss") continue;
    const normalized = token.replace(/^(-[cmp])(?=[^=])/u, "$1=");
    if (CODEX_CONFLICTING_VALUE_FLAGS.has(normalized)) {
      if (tokens[index + 1] !== undefined) index++;
      continue;
    }
    if (CODEX_CONFLICTING_VALUE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
      continue;
    }
    if (normalized === "--enable" || normalized === "--disable") {
      const next = tokens[index + 1];
      if (next !== undefined && isConflictingFeatureFlagValue(next)) {
        index++;
        continue;
      }
    } else if (
      (normalized.startsWith("--enable=") &&
        isConflictingFeatureFlagValue(normalized.slice("--enable=".length))) ||
      (normalized.startsWith("--disable=") &&
        isConflictingFeatureFlagValue(normalized.slice("--disable=".length)))
    ) {
      continue;
    }
    if (normalized === "-c" || normalized === "--config") {
      const next = tokens[index + 1];
      if (next !== undefined && CODEX_GATEWAY_CONFIG_KEY.test(next)) {
        index++;
        continue;
      }
    } else if (
      (normalized.startsWith("-c=") && CODEX_GATEWAY_CONFIG_KEY.test(normalized.slice(3))) ||
      (normalized.startsWith("--config=") && CODEX_GATEWAY_CONFIG_KEY.test(normalized.slice(9)))
    ) {
      continue;
    }
    kept.push(token);
  }
  return kept;
};

const overlayEnvironment = (
  existing: ManagedProviderInstance["environment"],
  overlay: NonNullable<ManagedProviderInstance["environment"]>,
): NonNullable<ManagedProviderInstance["environment"]> => {
  const names = new Set(overlay.map((v) => v.name.toUpperCase()));
  const preserved = (existing ?? []).filter((v) => !names.has(v.name.toUpperCase()));
  return [...preserved, ...overlay];
};

const buildCodexGatewayLaunchArgs = (
  existingLaunchArgs: string | undefined,
  context: AiGatewayRuntimeContext,
  azure: AzureOpenAiGatewayContext,
): string => {
  const baseUrl = aiGatewayAzureOpenAiBaseUrl({
    accountId: context.accountId,
    gatewayId: context.gatewayId,
    resourceName: azure.resourceName,
  });
  const providerTable = [
    'name="Plana Azure OpenAI"',
    `base_url=${JSON.stringify(baseUrl)}`,
    'wire_api="responses"',
    "requires_openai_auth=false",
    "supports_websockets=false",
    `env_http_headers={"cf-aig-authorization"=${JSON.stringify(PLANA_AI_GATEWAY_AUTH_ENV)}}`,
    `http_headers={${Object.entries(gatewayHeaders(context, "codex"))
      .map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`)
      .join(",")}}`,
  ].join(",");
  const overrides = [
    `model=${JSON.stringify(azure.deploymentName)}`,
    `model_provider=${JSON.stringify(PLANA_AZURE_CODEX_PROVIDER_ID)}`,
    `model_providers.${PLANA_AZURE_CODEX_PROVIDER_ID}={${providerTable}}`,
    // Exclude the AI Gateway bearer token from agent-executed shell commands.
    `shell_environment_policy.exclude=[${JSON.stringify(PLANA_AI_GATEWAY_AUTH_ENV)}]`,
    // Disable native Codex subagents so child threads cannot bypass lockedModel.
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    "agents.enabled=false",
  ];
  const preserved = stripConflictingCodexArgs(existingLaunchArgs).map(formatCliToken);
  return [...preserved, ...overrides.flatMap((entry) => ["-c", quoteCli(entry)])].join(" ");
};

export const applyAiGatewayPolicy = (
  document: ManagedPolicyDocument,
  context: AiGatewayRuntimeContext,
): ManagedPolicyDocument => {
  const allowed = document.limits?.providers?.allowedDrivers;
  const applyClaude = context.anthropic && (!allowed || allowed.includes(CLAUDE_DRIVER));
  // Older hosts must be able to reload policy before they can upgrade.
  const azureOpenAi =
    context.supportsLockedModel && (!allowed || allowed.includes(CODEX_DRIVER))
      ? context.azureOpenAi
      : undefined;
  if (!applyClaude && azureOpenAi === undefined) return document;

  const existingInstances = document.limits?.providers?.instances;
  const nextInstances: Record<string, ManagedProviderInstance> = { ...existingInstances };

  if (applyClaude) {
    const gatewayEnv: NonNullable<ManagedProviderInstance["environment"]> = [
      // The managed provider uses the TypeScript Agent SDK. Anthropic classifies usage by
      // entrypoint, and the SDK has a separate field for the calling application.
      { name: "CLAUDE_CODE_ENTRYPOINT", value: "sdk-ts" },
      { name: "CLAUDE_AGENT_SDK_CLIENT_APP", value: "plana-t3-code" },
      { name: "ANTHROPIC_BASE_URL", value: aiGatewayAnthropicBaseUrl(context) },
      // Empty API key keeps x-api-key off the request; non-secret sentinel satisfies Claude Code's auth gate.
      { name: "ANTHROPIC_API_KEY", value: "" },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "plana-ai-gateway" },
      {
        name: "ANTHROPIC_CUSTOM_HEADERS",
        value: [
          `cf-aig-authorization: Bearer ${context.gatewayToken}`,
          ...Object.entries(gatewayHeaders(context, "claude")).map(
            ([key, value]) => `${key}: ${value}`,
          ),
        ].join("\n"),
        sensitive: true,
      },
    ];
    const existingClaude = existingInstances?.[CLAUDE_DRIVER];
    nextInstances[CLAUDE_DRIVER] = {
      ...existingClaude,
      locked: true,
      environment: overlayEnvironment(existingClaude?.environment, gatewayEnv),
    };
  }

  if (azureOpenAi !== undefined) {
    // Keep the gateway token in a sensitive env var (redacted for clients) and reference it via
    // Codex's `env_http_headers`; `requires_openai_auth=false` keeps Authorization off the request
    // so AI Gateway injects its stored Azure OpenAI BYOK key.
    const codexGatewayEnv: NonNullable<ManagedProviderInstance["environment"]> = [
      { name: "OPENAI_BASE_URL", value: "" },
      {
        name: PLANA_AI_GATEWAY_AUTH_ENV,
        value: `Bearer ${context.gatewayToken}`,
        sensitive: true,
      },
    ];
    const existingCodex = existingInstances?.[CODEX_DRIVER];
    nextInstances[CODEX_DRIVER] = {
      ...existingCodex,
      locked: true,
      binaryPath: existingCodex?.binaryPath ?? "codex",
      lockedModel: azureOpenAi.deploymentName,
      launchArgs: buildCodexGatewayLaunchArgs(existingCodex?.launchArgs, context, azureOpenAi),
      environment: overlayEnvironment(existingCodex?.environment, codexGatewayEnv),
    };
  }

  return {
    ...document,
    limits: {
      ...document.limits,
      providers: {
        ...document.limits?.providers,
        instances: nextInstances,
      },
    },
  };
};

export const gatewayConfiguration = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const providers = yield* EnabledAiGatewayProviders;
  const azureOpenAi = providers.includes("azure-openai")
    ? yield* PlanaAzureOpenAiConfig
    : undefined;
  return { profile: gatewayProfile(stage), providers, azureOpenAi };
});

const PlanaAiGatewayStore = Cloudflare.SecretsStore.Store("PlanaAiGatewaySecretsStore");

const declareGateway = Effect.fn("Plana.declareGateway")(function* (legacy: boolean) {
  const { stage } = yield* Alchemy.Stack;
  const profile = gatewayProfile(stage);
  const id = legacy ? profile.legacyId : profile.id;
  const store = yield* PlanaAiGatewayStore;
  const dailyLimit = Option.getOrUndefined(
    yield* Config.option(
      Config.schema(
        Schema.NumberFromString.check(Schema.isFinite(), Schema.isGreaterThan(0)),
        "PLANA_AI_GATEWAY_DAILY_USD",
      ),
    ),
  );
  return yield* Cloudflare.AI.Gateway(legacy || !id ? "PlanaAiGateway" : "PlanaStageGateway", {
    ...(id === undefined ? {} : { id }),
    ...(dailyLimit === undefined
      ? {}
      : {
          spendLimits: {
            enabled: true,
            rules: [
              { limitType: "cost", limit: dailyLimit, window: "1 day", technique: "sliding" },
            ],
          },
        }),
    storeId: store.storeId,
    authentication: true,
    collectLogs: true,
    logManagement: 100_000,
    logManagementStrategy: "DELETE_OLDEST",
  });
});

export const PlanaAiGateway = declareGateway(false);

export const gatewayRunPolicy = (accountId: string, internalId: string) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(internalId)) {
    throw new Error("Expected a Cloudflare AI Gateway internal UUID");
  }
  return {
    effect: "allow" as const,
    permissionGroups: ["Individual AI Gateway Run" as const],
    resources: {
      [`com.cloudflare.api.account.${accountId}`]: {
        [`com.cloudflare.api.account.aig.gateway.${internalId}`]: "*",
      },
    },
  };
};

export const PlanaAiGatewayRunToken = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const gateway = yield* PlanaAiGateway;
  return yield* Cloudflare.ApiToken.AccountApiToken("PlanaAiGatewayRunToken", {
    name: stage === "prod" ? "plana-ai-gateway-run" : `plana-ai-gateway-run-${stage}`,
    policies: [
      // Alchemy exposes the gateway slug. Cloudflare scopes tokens to the immutable internal ID.
      Output.all(gateway.accountId, gateway.gatewayId).pipe(
        Output.mapEffect(([accountId, id]) =>
          getAiGateway({ accountId, id }).pipe(
            Effect.map(({ internalId }) => gatewayRunPolicy(accountId, internalId)),
            Effect.orDie,
          ),
        ),
      ),
    ],
  });
});

export const gatewayProviderKeys = Effect.fn("Plana.gatewayProviderKeys")(function* (
  providers: ReadonlyArray<ManagedAiGatewayProvider>,
) {
  const { stage } = yield* Alchemy.Stack;
  const store = yield* PlanaAiGatewayStore;
  const profile = gatewayProfile(stage);
  const gateway = yield* PlanaAiGateway;
  // Retain the old resources for log access without granting the run token access to them.
  const legacy = profile.legacyId ? yield* declareGateway(true) : undefined;
  for (const provider of providers) {
    const azure = provider === "azure-openai";
    const value = yield* Config.schema(
      Schema.RedactedFromValue(Schema.NonEmptyString),
      azure ? "AZURE_OPENAI_API_KEY" : "ANTHROPIC_API_KEY",
    );
    const suffix = azure ? "AzureOpenAiKey" : "AnthropicKey";
    for (const target of legacy ? [legacy, gateway] : [gateway]) {
      const prefix = target === gateway && profile.id ? "PlanaStageGateway" : "PlanaAiGateway";
      yield* Cloudflare.AI.ProviderKey(prefix + suffix, {
        store,
        gatewayId: target.gatewayId,
        providerSlug: provider,
        defaultConfig: true,
        value,
        comment: `Plana managed ${provider} key (${stage})`,
      });
    }
  }
  if (stage === "prod") {
    // The existing Bedrock key is externally managed in Cloudflare Secrets Store.
    const alias = "plana-bedrock";
    const secret = Cloudflare.SecretsStore.Secret.lookup({
      storeId: store.storeId,
      name: Output.interpolate`${gateway.gatewayId}_aws-bedrock_${alias}`,
    });
    yield* Cloudflare.AI.GatewayProvider("PlanaStageGatewayBedrock", {
      gatewayId: gateway.gatewayId,
      providerSlug: "aws-bedrock",
      alias,
      secretId: secret.secretId,
      defaultConfig: true,
    });
  }
});
