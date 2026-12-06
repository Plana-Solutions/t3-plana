import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  type BraintrustPromptScope,
  type ResolvedBraintrustConfig,
  makeBraintrustConfigResolver,
  selectPromptSlugForScope,
} from "./BraintrustConfig.ts";

const FETCH_TIMEOUT = Duration.seconds(10);
const PROMPT_CACHE_CAPACITY = 64;

export class BraintrustPromptNotConfiguredError extends Schema.TaggedError<BraintrustPromptNotConfiguredError>()(
  "BraintrustPromptNotConfiguredError",
  {
    missing: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Braintrust prompt loading is not configured (missing: ${this.missing.join(", ")}).`;
  }
}

export class BraintrustPromptNotFoundError extends Schema.TaggedError<BraintrustPromptNotFoundError>()(
  "BraintrustPromptNotFoundError",
  {
    project: Schema.String,
    slug: Schema.String,
    environment: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const envPart = this.environment === undefined ? "" : ` (environment: ${this.environment})`;
    return `Braintrust prompt "${this.slug}" was not found in project "${this.project}"${envPart}.`;
  }
}

export class BraintrustPromptRequestError extends Schema.TaggedError<BraintrustPromptRequestError>()(
  "BraintrustPromptRequestError",
  {
    slug: Schema.String,
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? `Failed to fetch Braintrust prompt "${this.slug}".`
      : `Braintrust returned HTTP ${this.status} while fetching prompt "${this.slug}".`;
  }
}

export class BraintrustPromptInvalidError extends Schema.TaggedError<BraintrustPromptInvalidError>()(
  "BraintrustPromptInvalidError",
  {
    slug: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Braintrust prompt "${this.slug}" is invalid: ${this.reason}.`;
  }
}

export type BraintrustPromptError =
  | BraintrustPromptNotConfiguredError
  | BraintrustPromptNotFoundError
  | BraintrustPromptRequestError
  | BraintrustPromptInvalidError;

export interface LoadedBraintrustPrompt {
  readonly id: string;
  readonly slug: string;
  readonly version: string;
  readonly systemPrompt: string;
}

export interface ResolvedBraintrustThreadPrompt {
  readonly id: string;
  readonly slug: string;
  readonly version: string;
  readonly scope: BraintrustPromptScope;
  readonly systemPrompt: string;
}

export interface BraintrustPromptCacheEntrySummary {
  readonly slug: string;
  readonly status: "loaded" | "missing" | "error";
  readonly id?: string | undefined;
  readonly version?: string | undefined;
  readonly fetchedAtMs: number;
}

export interface BraintrustPromptStatus {
  readonly configured: boolean;
  readonly apiKeyConfigured: boolean;
  readonly apiUrl: string;
  readonly project: string | undefined;
  readonly environment: string | undefined;
  readonly cacheTtlMs: number;
  readonly slugs: {
    readonly defaultSlug: string;
    readonly portfolioSlug: string | undefined;
    readonly propertySlug: string | undefined;
    readonly usingPlaceholderDefault: boolean;
  };
  readonly cached: ReadonlyArray<BraintrustPromptCacheEntrySummary>;
}

const BraintrustContentPartSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
});

const BraintrustMessageSchema = Schema.Struct({
  role: Schema.String,
  content: Schema.Union([Schema.String, Schema.Array(BraintrustContentPartSchema)]),
});

const BraintrustPromptObjectSchema = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  _xact_id: Schema.optional(Schema.String),
  prompt_data: Schema.optional(
    Schema.Struct({
      prompt: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          messages: Schema.optional(Schema.Array(BraintrustMessageSchema)),
          content: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

const BraintrustPromptListResponseSchema = Schema.Struct({
  objects: Schema.Array(BraintrustPromptObjectSchema),
});

const BraintrustPromptResponseSchema = Schema.Union([
  BraintrustPromptListResponseSchema,
  BraintrustPromptObjectSchema,
]);

type BraintrustPromptObject = typeof BraintrustPromptObjectSchema.Type;

type CacheEntry =
  | {
      readonly configKey: string;
      readonly slug: string;
      readonly status: "loaded";
      readonly prompt: LoadedBraintrustPrompt;
      readonly fetchedAtMs: number;
      readonly ttlMs: number;
    }
  | {
      readonly configKey: string;
      readonly slug: string;
      readonly status: "missing" | "error";
      readonly lastKnown?: LoadedBraintrustPrompt | undefined;
      readonly fetchedAtMs: number;
      readonly ttlMs: number;
    };

function messageContentText(content: (typeof BraintrustMessageSchema.Type)["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === undefined || part.type === "text" ? (part.text ?? "") : ""))
    .join("");
}

/** Extract the system prompt text from a Braintrust `/v1/prompt` object. */
function parseBraintrustPromptObject(
  object: BraintrustPromptObject,
): Effect.Effect<LoadedBraintrustPrompt, BraintrustPromptInvalidError> {
  const prompt = object.prompt_data?.prompt;
  const systemMessages = (prompt?.messages ?? [])
    .filter((message) => message.role === "system")
    .map((message) => messageContentText(message.content).trim())
    .filter((text) => text.length > 0);

  const fallbackCompletion =
    prompt?.type === "completion" && typeof prompt.content === "string"
      ? prompt.content.trim()
      : "";

  const systemPrompt = systemMessages.length > 0 ? systemMessages.join("\n\n") : fallbackCompletion;
  if (systemPrompt.length === 0) {
    return Effect.fail(
      new BraintrustPromptInvalidError({
        slug: object.slug,
        reason: "prompt contains no non-empty system message",
      }),
    );
  }

  return Effect.succeed({
    id: object.id,
    slug: object.slug,
    version: object._xact_id ?? "latest",
    systemPrompt,
  });
}

/** Render simple `{{property_name}}` placeholders when present in a system prompt template. */
function renderBraintrustPromptTemplate(
  template: string,
  variables: { readonly propertyName?: string | undefined },
): string {
  if (variables.propertyName === undefined || !template.includes("{{")) return template;
  return template.replaceAll(/\{\{\s*property_name\s*\}\}/g, variables.propertyName);
}

function missingConfiguration(config: ResolvedBraintrustConfig): ReadonlyArray<string> {
  return [
    ...(config.apiKey === undefined ? ["BRAINTRUST_API_KEY"] : []),
    ...(config.project === undefined ? ["BRAINTRUST_PROJECT"] : []),
  ];
}

function configSignature(config: ResolvedBraintrustConfig): string {
  return JSON.stringify([config.apiUrl, config.project ?? null, config.environment ?? null]);
}

function promptCacheKey(config: ResolvedBraintrustConfig, slug: string): string {
  return JSON.stringify([config.apiUrl, config.project ?? null, config.environment ?? null, slug]);
}

function slugFromCacheKey(key: string): string {
  const parsed = JSON.parse(key) as [string, string | null, string | null, string];
  return parsed[3];
}

export class BraintrustPrompts extends Context.Service<
  BraintrustPrompts,
  {
    readonly resolveForThread: (input: {
      readonly scope: BraintrustPromptScope;
      readonly propertyName?: string | undefined;
    }) => Effect.Effect<ResolvedBraintrustThreadPrompt | undefined>;
    readonly fetchPrompt: (
      slug: string,
    ) => Effect.Effect<LoadedBraintrustPrompt, BraintrustPromptError>;
    readonly warm: () => Effect.Effect<void>;
    readonly status: () => Effect.Effect<BraintrustPromptStatus>;
  }
>()("t3/braintrust/BraintrustPrompts") {}

const makeWithResolver = Effect.fn("BraintrustPrompts.make")(function* (
  resolveConfig: Effect.Effect<ResolvedBraintrustConfig>,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const lastKnownRef = yield* Ref.make(new Map<string, LoadedBraintrustPrompt>());

  const fetchPromptUnbounded = Effect.fn("BraintrustPrompts.fetchPrompt")(function* (
    config: ResolvedBraintrustConfig,
    slug: string,
  ): Effect.fn.Return<LoadedBraintrustPrompt, BraintrustPromptError> {
    const missing = missingConfiguration(config);
    if (missing.length > 0 || config.apiKey === undefined || config.project === undefined) {
      return yield* new BraintrustPromptNotConfiguredError({ missing: [...missing] });
    }
    const project = config.project;

    const request = HttpClientRequest.get(`${config.apiUrl}/v1/prompt`).pipe(
      HttpClientRequest.setUrlParams({
        project_name: project,
        slug,
        limit: "1",
        ...(config.environment === undefined ? {} : { environment: config.environment }),
      }),
      HttpClientRequest.bearerToken(config.apiKey),
      HttpClientRequest.setHeader("accept", "application/json"),
    );

    const response = yield* httpClient
      .execute(request)
      .pipe(Effect.mapError((cause) => new BraintrustPromptRequestError({ slug, cause })));

    const payload = yield* HttpClientResponse.matchStatus(response, {
      404: () =>
        Effect.fail(
          new BraintrustPromptNotFoundError({
            project,
            slug,
            ...(config.environment === undefined ? {} : { environment: config.environment }),
          }),
        ),
      "2xx": (res) =>
        HttpClientResponse.schemaBodyJson(BraintrustPromptResponseSchema)(res).pipe(
          Effect.mapError(
            (cause) =>
              new BraintrustPromptInvalidError({
                slug,
                reason:
                  cause._tag === "SchemaError"
                    ? "response payload does not match Braintrust prompt schema"
                    : "response body is not valid JSON",
                cause,
              }),
          ),
        ),
      orElse: (res) => Effect.fail(new BraintrustPromptRequestError({ slug, status: res.status })),
    });

    const candidate =
      "objects" in payload
        ? (payload.objects.find((entry) => entry.slug === slug) ?? payload.objects[0])
        : payload;

    if (candidate === undefined) {
      return yield* new BraintrustPromptNotFoundError({
        project,
        slug,
        ...(config.environment === undefined ? {} : { environment: config.environment }),
      });
    }

    return yield* parseBraintrustPromptObject(candidate);
  });

  // One deadline for the request and its body: headers can arrive and the body still stall.
  const fetchPromptWithConfig = (config: ResolvedBraintrustConfig, slug: string) =>
    fetchPromptUnbounded(config, slug).pipe(
      Effect.timeoutOrElse({
        duration: FETCH_TIMEOUT,
        orElse: () => Effect.fail(new BraintrustPromptRequestError({ slug })),
      }),
    );

  const fetchPrompt = Effect.fn("BraintrustPrompts.fetchPromptNow")(function* (slug: string) {
    const config = yield* resolveConfig;
    return yield* fetchPromptWithConfig(config, slug);
  });

  const fallbackEntry = Effect.fnUntraced(function* (
    key: string,
    config: ResolvedBraintrustConfig,
    slug: string,
    status: "missing" | "error",
  ): Effect.fn.Return<CacheEntry> {
    const fetchedAtMs = yield* Clock.currentTimeMillis;
    const previousPrompt = (yield* Ref.get(lastKnownRef)).get(key);

    // Only log once per TTL window so missing placeholder slugs stay quiet on hot turns.
    yield* Effect.logWarning("Braintrust system prompt unavailable; continuing without it.", {
      slug,
      project: config.project,
      status,
      usingPlaceholderDefault: config.prompts.usingPlaceholderDefault,
    });

    return {
      configKey: configSignature(config),
      slug,
      status,
      ...(previousPrompt === undefined ? {} : { lastKnown: previousPrompt }),
      fetchedAtMs,
      ttlMs: config.cacheTtlMs,
    };
  });

  const cache = yield* Cache.makeWith<string, CacheEntry>(
    (key) =>
      Effect.gen(function* () {
        const config = yield* resolveConfig;
        const slug = slugFromCacheKey(key);
        return yield* fetchPromptWithConfig(config, slug).pipe(
          Effect.flatMap((prompt) =>
            Effect.gen(function* () {
              const fetchedAtMs = yield* Clock.currentTimeMillis;
              yield* Ref.update(lastKnownRef, (current) => {
                const next = new Map(current);
                next.set(key, prompt);
                return next;
              });
              return {
                configKey: configSignature(config),
                slug,
                status: "loaded" as const,
                prompt,
                fetchedAtMs,
                ttlMs: config.cacheTtlMs,
              } satisfies CacheEntry;
            }),
          ),
          Effect.catchTags({
            BraintrustPromptNotFoundError: () => fallbackEntry(key, config, slug, "missing"),
            BraintrustPromptNotConfiguredError: () => fallbackEntry(key, config, slug, "error"),
            BraintrustPromptRequestError: () => fallbackEntry(key, config, slug, "error"),
            BraintrustPromptInvalidError: () => fallbackEntry(key, config, slug, "error"),
          }),
        );
      }),
    {
      capacity: PROMPT_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? Duration.millis(exit.value.ttlMs) : Duration.zero,
    },
  );

  const loadSlugCached = Effect.fn("BraintrustPrompts.loadSlugCached")(function* (
    config: ResolvedBraintrustConfig,
    slug: string,
  ): Effect.fn.Return<LoadedBraintrustPrompt | undefined> {
    if (missingConfiguration(config).length > 0) return undefined;
    const entry = yield* Cache.get(cache, promptCacheKey(config, slug));
    return entry.status === "loaded" ? entry.prompt : entry.lastKnown;
  });

  const resolveForThread = Effect.fn("BraintrustPrompts.resolveForThread")(function* (input: {
    readonly scope: BraintrustPromptScope;
    readonly propertyName?: string | undefined;
  }): Effect.fn.Return<ResolvedBraintrustThreadPrompt | undefined> {
    const config = yield* resolveConfig;
    const slug = selectPromptSlugForScope(config.prompts, input.scope);
    const loaded = yield* loadSlugCached(config, slug);
    if (loaded === undefined) return undefined;
    return {
      id: loaded.id,
      slug: loaded.slug,
      version: loaded.version,
      scope: input.scope,
      systemPrompt: renderBraintrustPromptTemplate(loaded.systemPrompt, {
        propertyName: input.propertyName,
      }),
    };
  });

  const warm = Effect.fn("BraintrustPrompts.warm")(function* () {
    const config = yield* resolveConfig;
    if (missingConfiguration(config).length > 0) return;
    const uniqueSlugs = Array.from(
      new Set(
        [
          config.prompts.defaultSlug,
          config.prompts.portfolioSlug,
          config.prompts.propertySlug,
        ].filter((slug): slug is string => slug !== undefined),
      ),
    );
    yield* Effect.forEach(uniqueSlugs, (slug) => loadSlugCached(config, slug), {
      concurrency: "unbounded",
      discard: true,
    });
  });

  const status = Effect.fn("BraintrustPrompts.status")(function* () {
    const config = yield* resolveConfig;
    const activeConfigKey = configSignature(config);
    const entries = yield* Cache.values(cache);
    const cached: Array<BraintrustPromptCacheEntrySummary> = [];
    for (const entry of entries) {
      if (entry.configKey !== activeConfigKey) continue;
      cached.push({
        slug: entry.slug,
        status: entry.status,
        ...(entry.status === "loaded"
          ? { id: entry.prompt.id, version: entry.prompt.version }
          : entry.lastKnown === undefined
            ? {}
            : { id: entry.lastKnown.id, version: entry.lastKnown.version }),
        fetchedAtMs: entry.fetchedAtMs,
      });
    }
    return {
      configured: missingConfiguration(config).length === 0,
      apiKeyConfigured: config.apiKey !== undefined,
      apiUrl: config.apiUrl,
      project: config.project,
      environment: config.environment,
      cacheTtlMs: config.cacheTtlMs,
      slugs: config.prompts,
      cached,
    } satisfies BraintrustPromptStatus;
  });

  return BraintrustPrompts.of({
    resolveForThread,
    fetchPrompt,
    warm,
    status,
  });
});

export const makeBraintrustPrompts = (config: ResolvedBraintrustConfig) =>
  makeWithResolver(Effect.succeed(config));

const make = Effect.gen(function* () {
  const resolver = yield* makeBraintrustConfigResolver;
  return yield* makeWithResolver(resolver.current);
});

export const layer = Layer.effect(BraintrustPrompts, make);
