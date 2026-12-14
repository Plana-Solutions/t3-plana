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

export type ClaudeUpstream =
  | ({ readonly kind: "gateway" } & AiGatewayRuntimeContext)
  | {
      readonly kind: "proxy";
      readonly baseUrl: string;
      readonly apiKey: string;
      readonly headers?: string;
    };

export const resolveClaudeProxy = (input: {
  readonly stage: string;
  readonly url: string | undefined;
  readonly key: string | undefined;
  readonly headers: string | undefined;
}): Extract<ClaudeUpstream, { kind: "proxy" }> | undefined => {
  if (input.stage === "prod" && (input.url || input.key || input.headers)) {
    throw new Error("Claude proxy settings are not allowed in prod");
  }
  if (!!input.url !== !!input.key) {
    throw new Error("PLANA_CLAUDE_PROXY_URL and PLANA_CLAUDE_PROXY_KEY must be set together");
  }
  if (!input.url || !input.key) {
    if (input.headers) throw new Error("PLANA_CLAUDE_PROXY_HEADERS requires a proxy URL and key");
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new Error("PLANA_CLAUDE_PROXY_URL must be an HTTPS origin without a path");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("PLANA_CLAUDE_PROXY_URL must be an HTTPS origin without a path");
  }
  return {
    kind: "proxy",
    baseUrl: url.origin,
    apiKey: input.key,
    ...(input.headers ? { headers: input.headers } : {}),
  };
};

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

export const aiGatewayAnthropicBaseUrl = (
  ctx: Pick<AiGatewayRuntimeContext, "accountId" | "gatewayId">,
): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(ctx.accountId)}/${encodeURIComponent(ctx.gatewayId)}/anthropic`;

const claudeUpstreamEnvironment = (
  upstream: ClaudeUpstream,
): NonNullable<ManagedProviderInstance["environment"]> => [
  // The managed provider uses the TypeScript Agent SDK. Anthropic classifies usage by
  // entrypoint, and the SDK has a separate field for the calling application.
  { name: "CLAUDE_CODE_ENTRYPOINT", value: "sdk-ts" },
  { name: "CLAUDE_AGENT_SDK_CLIENT_APP", value: "plana-t3-code" },
  {
    name: "ANTHROPIC_BASE_URL",
    value: upstream.kind === "gateway" ? aiGatewayAnthropicBaseUrl(upstream) : upstream.baseUrl,
  },
  // Empty API key keeps x-api-key off the request.
  { name: "ANTHROPIC_API_KEY", value: "" },
  ...(upstream.kind === "gateway"
    ? [
        // Non-secret sentinel satisfies Claude Code's auth gate; the gateway token rides in the headers.
        { name: "ANTHROPIC_AUTH_TOKEN", value: "plana-ai-gateway" },
        {
          name: "ANTHROPIC_CUSTOM_HEADERS",
          value: [
            `cf-aig-authorization: Bearer ${upstream.gatewayToken}`,
            `cf-aig-metadata: ${JSON.stringify({ orgId: upstream.orgId })}`,
            "cf-aig-no-wholesale: true",
          ].join("\n"),
          sensitive: true,
        },
      ]
    : [
        { name: "ANTHROPIC_AUTH_TOKEN", value: upstream.apiKey, sensitive: true },
        ...(upstream.headers
          ? [{ name: "ANTHROPIC_CUSTOM_HEADERS", value: upstream.headers, sensitive: true }]
          : []),
      ]),
];

export const applyClaudeUpstreamPolicy = (
  document: ManagedPolicyDocument,
  upstream: ClaudeUpstream,
): ManagedPolicyDocument => {
  const allowed = document.limits?.providers?.allowedDrivers;
  if (allowed && !allowed.includes(CLAUDE_DRIVER)) return document;
  const pinned = claudeUpstreamEnvironment(upstream);
  const existingInstances = document.limits?.providers?.instances;
  const existingClaude = existingInstances?.[CLAUDE_DRIVER];
  const pinnedNames = new Set(pinned.map((v) => v.name.toUpperCase()));
  pinnedNames.add("ANTHROPIC_CUSTOM_HEADERS");
  const preserved = (existingClaude?.environment ?? []).filter(
    (v) => !pinnedNames.has(v.name.toUpperCase()),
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
            environment: [...preserved, ...pinned],
          },
        },
      },
    },
  };
};

export const applyAiGatewayPolicy = (
  document: ManagedPolicyDocument,
  context: AiGatewayRuntimeContext,
) => applyClaudeUpstreamPolicy(document, { kind: "gateway", ...context });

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
