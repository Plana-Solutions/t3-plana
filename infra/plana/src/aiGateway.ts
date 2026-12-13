import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  ProviderDriverKind,
  type ManagedPolicyDocument,
  type ManagedProviderInstance,
} from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const MANAGED_AI_GATEWAY_PROVIDERS = ["anthropic"] as const;
export type ManagedAiGatewayProvider = (typeof MANAGED_AI_GATEWAY_PROVIDERS)[number];

export const resolveEnabledAiGatewayProviders = (
  raw: string | undefined,
): ReadonlyArray<ManagedAiGatewayProvider> => {
  if (!raw?.trim()) return MANAGED_AI_GATEWAY_PROVIDERS;
  const tokens = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return tokens.includes("none")
    ? []
    : MANAGED_AI_GATEWAY_PROVIDERS.filter((provider) => tokens.includes(provider));
};

export const EnabledAiGatewayProviders = Config.option(
  Config.String("PLANA_AI_GATEWAY_PROVIDERS"),
).pipe(Effect.map((raw) => resolveEnabledAiGatewayProviders(Option.getOrUndefined(raw))));

export interface AiGatewayRuntimeContext {
  readonly accountId: string;
  readonly gatewayId: string;
  readonly gatewayToken: string;
  readonly orgId: string;
}

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

export const aiGatewayAnthropicBaseUrl = (
  ctx: Pick<AiGatewayRuntimeContext, "accountId" | "gatewayId">,
): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(ctx.accountId)}/${encodeURIComponent(ctx.gatewayId)}/anthropic`;

export const applyAiGatewayPolicy = (
  document: ManagedPolicyDocument,
  context: AiGatewayRuntimeContext,
): ManagedPolicyDocument => {
  const allowed = document.limits?.providers?.allowedDrivers;
  if (allowed && !allowed.includes(CLAUDE_DRIVER)) return document;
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
        `cf-aig-metadata: ${JSON.stringify({ orgId: context.orgId })}`,
        "cf-aig-no-wholesale: true",
      ].join("\n"),
      sensitive: true,
    },
  ];
  const existingInstances = document.limits?.providers?.instances;
  const existingClaude = existingInstances?.[CLAUDE_DRIVER];
  const gatewayNames = new Set(gatewayEnv.map((v) => v.name.toUpperCase()));
  const preserved = (existingClaude?.environment ?? []).filter(
    (v) => !gatewayNames.has(v.name.toUpperCase()),
  );
  return {
    ...document,
    limits: {
      ...document.limits,
      providers: {
        ...document.limits?.providers,
        instances: {
          ...existingInstances,
          [CLAUDE_DRIVER]: {
            ...existingClaude,
            locked: true,
            environment: [...preserved, ...gatewayEnv],
          },
        },
      },
    },
  };
};

const PlanaAiGatewayStore = Cloudflare.SecretsStore.Store("PlanaAiGatewaySecretsStore");

export const PlanaAiGateway = Effect.gen(function* () {
  const store = yield* PlanaAiGatewayStore;
  return yield* Cloudflare.AI.Gateway("PlanaAiGateway", {
    storeId: store.storeId,
    authentication: true,
    collectLogs: true,
    logManagement: 100_000,
    logManagementStrategy: "DELETE_OLDEST",
  });
});

export const PlanaAiGatewayRunToken = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const gateway = yield* PlanaAiGateway;
  return yield* Cloudflare.ApiToken.AccountApiToken("PlanaAiGatewayRunToken", {
    name: stage === "prod" ? "plana-ai-gateway-run" : `plana-ai-gateway-run-${stage}`,
    policies: [
      gateway.accountId.pipe(
        Output.map((accountId) => ({
          effect: "allow" as const,
          permissionGroups: ["AI Gateway Run" as const],
          resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
        })),
      ),
    ],
  });
});

export const PlanaAiGatewayAnthropicKey = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const store = yield* PlanaAiGatewayStore;
  const gateway = yield* PlanaAiGateway;
  const value = yield* Config.schema(
    Schema.RedactedFromValue(Schema.NonEmptyString),
    "ANTHROPIC_API_KEY",
  );
  return yield* Cloudflare.AI.ProviderKey("PlanaAiGatewayAnthropicKey", {
    store,
    gatewayId: gateway.gatewayId,
    providerSlug: "anthropic",
    defaultConfig: true,
    value,
    comment: `Plana managed anthropic key (${stage})`,
  });
});
