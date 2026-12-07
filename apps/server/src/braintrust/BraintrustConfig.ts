import {
  BraintrustTracingAgent,
  TrimmedNonEmptyString,
  type ManagedPolicyBraintrust,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

export const DEFAULT_BRAINTRUST_API_URL = "https://api-eu.braintrust.dev";
export const PLACEHOLDER_BRAINTRUST_SYSTEM_PROMPT_SLUG = "t3-plana-system";
const DEFAULT_BRAINTRUST_PROMPT_CACHE_TTL_MS = 60_000;
const DEFAULT_BRAINTRUST_TRACING_AGENTS: ReadonlyArray<BraintrustTracingAgent> = [
  "claude",
  "codex",
];

const BraintrustEnvironmentSlug = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const isBraintrustTracingAgent = Schema.is(BraintrustTracingAgent);
const decodeEnvironmentSlugOption = Schema.decodeUnknownOption(BraintrustEnvironmentSlug);

export const BraintrustTracingAgentsFromCsv = Schema.String.pipe(
  Schema.decodeTo(
    Schema.NonEmptyArray(BraintrustTracingAgent),
    SchemaTransformation.transform({
      decode: (raw) => {
        const agents: Array<BraintrustTracingAgent> = [];
        for (const token of raw.split(",")) {
          const normalized = token.trim().toLowerCase();
          if (isBraintrustTracingAgent(normalized) && !agents.includes(normalized)) {
            agents.push(normalized);
          }
        }
        return agents as unknown as readonly [
          BraintrustTracingAgent,
          ...Array<BraintrustTracingAgent>,
        ];
      },
      encode: (agents) => agents.join(","),
    }),
  ),
);

const TRUTHY_BOOLEAN_LITERALS = new Set(["true", "1", "yes", "on", "y"]);

const NormalizedBooleanLiteral = Schema.Literals([
  "true",
  "1",
  "yes",
  "on",
  "y",
  "false",
  "0",
  "no",
  "off",
  "n",
]);

const TrimmedCaseInsensitiveBoolean = TrimmedNonEmptyString.pipe(
  Schema.decodeTo(
    NormalizedBooleanLiteral,
    SchemaTransformation.transform({
      decode: (value) => value.toLowerCase() as typeof NormalizedBooleanLiteral.Type,
      encode: (value) => value,
    }),
  ),
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (value) => TRUTHY_BOOLEAN_LITERALS.has(value),
      encode: (value) => (value ? ("true" as const) : ("false" as const)),
    }),
  ),
);

const optionalConfig = <A>(config: Config.Config<A>): Config.Config<A | undefined> =>
  config.pipe(Config.orElse(() => Config.succeed(undefined)));

const BraintrustEnvConfig = Config.all({
  apiKey: optionalConfig(
    Config.schema(Schema.Redacted(TrimmedNonEmptyString), "BRAINTRUST_API_KEY"),
  ),
  apiUrl: optionalConfig(Config.schema(TrimmedNonEmptyString, "BRAINTRUST_API_URL")),
  project: optionalConfig(Config.schema(TrimmedNonEmptyString, "BRAINTRUST_PROJECT")),
  environment: optionalConfig(Config.schema(BraintrustEnvironmentSlug, "BRAINTRUST_ENVIRONMENT")),
  cacheTtlMs: optionalConfig(Config.schema(PositiveInt, "T3CODE_BRAINTRUST_PROMPT_CACHE_TTL_MS")),
  defaultSlug: optionalConfig(
    Config.schema(TrimmedNonEmptyString, "T3CODE_BRAINTRUST_SYSTEM_PROMPT_SLUG"),
  ),
  portfolioSlug: optionalConfig(
    Config.schema(TrimmedNonEmptyString, "T3CODE_BRAINTRUST_PORTFOLIO_PROMPT_SLUG"),
  ),
  propertySlug: optionalConfig(
    Config.schema(TrimmedNonEmptyString, "T3CODE_BRAINTRUST_PROPERTY_PROMPT_SLUG"),
  ),
  traceProject: optionalConfig(
    Config.schema(TrimmedNonEmptyString, "T3CODE_BRAINTRUST_TRACE_PROJECT"),
  ),
  traceAgents: optionalConfig(
    Config.schema(BraintrustTracingAgentsFromCsv, "T3CODE_BRAINTRUST_TRACE_AGENTS"),
  ),
  tracingEnabled: optionalConfig(
    Config.schema(TrimmedCaseInsensitiveBoolean, "T3CODE_BRAINTRUST_TRACING"),
  ),
});

export type BraintrustPromptScope = "portfolio" | "property";

export interface BraintrustPromptSlugs {
  readonly defaultSlug: string;
  readonly portfolioSlug: string | undefined;
  readonly propertySlug: string | undefined;
  readonly usingPlaceholderDefault: boolean;
}

export interface BraintrustTracingConfig {
  readonly enabled: boolean;
  readonly project: string | undefined;
  readonly apiUrl: string;
  readonly agents: ReadonlyArray<BraintrustTracingAgent>;
}

export interface ResolvedBraintrustConfig {
  readonly apiKey: Redacted.Redacted<string> | undefined;
  readonly apiUrl: string;
  readonly project: string | undefined;
  readonly environment: string | undefined;
  readonly cacheTtlMs: number;
  readonly prompts: BraintrustPromptSlugs;
  readonly tracing: BraintrustTracingConfig;
}

export interface BraintrustConfigResolver {
  readonly currentSync: () => ResolvedBraintrustConfig;
  readonly current: Effect.Effect<ResolvedBraintrustConfig>;
}

function definedEnvEntries(env: NodeJS.ProcessEnv): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) entries[key] = value;
  }
  return entries;
}

function normalizeApiUrl(value: string | undefined): string {
  const candidate = value ?? DEFAULT_BRAINTRUST_API_URL;
  return candidate.replace(/\/+$/, "");
}

/**
 * Resolve Braintrust settings from the server environment and optional `ManagedPolicy.braintrust`.
 * Environment variables take precedence; `BRAINTRUST_API_KEY` is only ever read from env.
 */
export function resolveBraintrustConfig(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly policy?: ManagedPolicyBraintrust | undefined;
}): ResolvedBraintrustConfig {
  const { policy } = input;
  const parsed = Effect.runSync(
    BraintrustEnvConfig.parse(ConfigProvider.fromEnv({ env: definedEnvEntries(input.env) })),
  );

  const apiKey = parsed.apiKey;
  const apiUrl = normalizeApiUrl(parsed.apiUrl ?? policy?.apiUrl);
  const project = parsed.project ?? policy?.project;
  const environment =
    parsed.environment ?? Option.getOrUndefined(decodeEnvironmentSlugOption(policy?.environment));
  const cacheTtlMs = parsed.cacheTtlMs ?? DEFAULT_BRAINTRUST_PROMPT_CACHE_TTL_MS;

  const configuredDefaultSlug = parsed.defaultSlug ?? policy?.prompts?.defaultSlug;
  const portfolioSlug = parsed.portfolioSlug ?? policy?.prompts?.portfolioSlug;
  const propertySlug = parsed.propertySlug ?? policy?.prompts?.propertySlug;

  const traceProject = parsed.traceProject ?? policy?.tracing?.project ?? project;
  const traceAgents =
    parsed.traceAgents ?? policy?.tracing?.agents ?? DEFAULT_BRAINTRUST_TRACING_AGENTS;
  const explicitTracingToggle = parsed.tracingEnabled ?? policy?.tracing?.enabled;
  const tracingEnabled =
    explicitTracingToggle ?? (apiKey !== undefined && traceProject !== undefined);

  return {
    apiKey,
    apiUrl,
    project,
    environment,
    cacheTtlMs,
    prompts: {
      defaultSlug: configuredDefaultSlug ?? PLACEHOLDER_BRAINTRUST_SYSTEM_PROMPT_SLUG,
      portfolioSlug,
      propertySlug,
      usingPlaceholderDefault:
        configuredDefaultSlug === undefined &&
        portfolioSlug === undefined &&
        propertySlug === undefined,
    },
    tracing: {
      enabled: tracingEnabled,
      project: traceProject,
      apiUrl,
      agents: traceAgents,
    },
  };
}

/** Build a live Braintrust config resolver bound to `HostProcess.Environment` and optional `ManagedPolicy`. */
export const makeBraintrustConfigResolver: Effect.Effect<BraintrustConfigResolver> = Effect.gen(
  function* () {
    const env = yield* HostProcess.Environment;
    const policyOption = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
    const currentSync = (): ResolvedBraintrustConfig =>
      resolveBraintrustConfig({
        env,
        policy: Option.isSome(policyOption) ? policyOption.value.document?.braintrust : undefined,
      });
    const current: Effect.Effect<ResolvedBraintrustConfig> = Option.isSome(policyOption)
      ? policyOption.value.current.pipe(
          Effect.map((snapshot) =>
            resolveBraintrustConfig({ env, policy: snapshot.document?.braintrust }),
          ),
        )
      : Effect.sync(currentSync);
    return { currentSync, current };
  },
);

export function selectPromptSlugForScope(
  prompts: BraintrustPromptSlugs,
  scope: BraintrustPromptScope,
): string {
  if (scope === "portfolio") return prompts.portfolioSlug ?? prompts.defaultSlug;
  return prompts.propertySlug ?? prompts.defaultSlug;
}

function tracingAgentForDriver(driver: ProviderDriverKind): BraintrustTracingAgent | undefined {
  if (driver === "claudeAgent") return "claude";
  if (driver === "codex") return "codex";
  return undefined;
}

const BRAINTRUST_TRACING_ENV_KEYS = new Set(["BRAINTRUST_API_KEY", "BRAINTRUST_API_URL"]);

export function buildBraintrustTracingEnvironment(
  config: ResolvedBraintrustConfig,
  driver: ProviderDriverKind,
): Record<string, string> {
  if (!config.tracing.enabled) return {};
  const agent = tracingAgentForDriver(driver);
  if (agent === undefined || !config.tracing.agents.includes(agent)) return {};
  // The `bt trace hook` routes by braintrust.json; it only needs credentials and the API host.
  return {
    BRAINTRUST_API_URL: config.tracing.apiUrl,
    ...(config.apiKey === undefined ? {} : { BRAINTRUST_API_KEY: Redacted.value(config.apiKey) }),
  };
}

/**
 * Apply Braintrust tracing credentials to a spawned agent's base environment.
 * Strips inherited Braintrust credentials when tracing is disabled or excluded for the driver.
 */
export function applyBraintrustTracingEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  config: ResolvedBraintrustConfig,
  driver: ProviderDriverKind,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (BRAINTRUST_TRACING_ENV_KEYS.has(key.toUpperCase())) continue;
    next[key] = value;
  }
  return {
    ...next,
    ...buildBraintrustTracingEnvironment(config, driver),
  };
}
