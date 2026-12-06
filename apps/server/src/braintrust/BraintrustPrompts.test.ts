import * as NodeServices from "@effect/platform-node/NodeServices";
import { ManagedPolicyDocument, ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  DEFAULT_BRAINTRUST_API_URL,
  PLACEHOLDER_BRAINTRUST_SYSTEM_PROMPT_SLUG,
  applyBraintrustTracingEnvironment,
  buildBraintrustTracingEnvironment,
  resolveBraintrustConfig,
  selectPromptSlugForScope,
} from "./BraintrustConfig.ts";
import * as BraintrustPrompts from "./BraintrustPrompts.ts";

const decodePolicyDocument = Schema.decodeUnknownSync(ManagedPolicyDocument);

function makeMockHttpClient(
  handler: (request: { readonly url: string; readonly headers: Record<string, string> }) => {
    readonly status: number;
    readonly body: unknown;
  },
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const result = handler({
          url: Option.match(HttpClientRequest.toUrl(request), {
            onNone: () => request.url,
            onSome: (url) => url.toString(),
          }),
          headers: request.headers as Record<string, string>,
        });
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(result.body), {
            status: result.status,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    ),
  );
}

it.effect("resolveBraintrustConfig defaults to EU, placeholder slug, and env precedence", () =>
  Effect.sync(() => {
    const bare = resolveBraintrustConfig({ env: {} });
    assert.equal(bare.apiUrl, DEFAULT_BRAINTRUST_API_URL);
    assert.equal(bare.prompts.defaultSlug, PLACEHOLDER_BRAINTRUST_SYSTEM_PROMPT_SLUG);
    assert.equal(bare.prompts.usingPlaceholderDefault, true);
    assert.equal(bare.tracing.enabled, false);
    assert.deepEqual(bare.tracing.agents, ["claude", "codex"]);

    const fromPolicyAndEnv = resolveBraintrustConfig({
      env: {
        BRAINTRUST_API_KEY: "bt-secret",
        BRAINTRUST_PROJECT: "env-project",
        T3CODE_BRAINTRUST_PROPERTY_PROMPT_SLUG: "plana-property-prompt",
      },
      policy: {
        apiUrl: "https://api-eu.braintrust.dev/",
        project: "policy-project",
        environment: "staging",
        prompts: {
          defaultSlug: "policy-default",
          portfolioSlug: "policy-portfolio",
        },
        tracing: {
          enabled: true,
          agents: ["claude"],
        },
      },
    });
    assert.isDefined(fromPolicyAndEnv.apiKey);
    assert.equal(Redacted.value(fromPolicyAndEnv.apiKey!), "bt-secret");
    assert.equal(String(fromPolicyAndEnv.apiKey), "<redacted>");
    assert.equal(fromPolicyAndEnv.apiUrl, "https://api-eu.braintrust.dev");
    assert.equal(fromPolicyAndEnv.project, "env-project");
    assert.equal(fromPolicyAndEnv.environment, "staging");
    assert.equal(fromPolicyAndEnv.prompts.usingPlaceholderDefault, false);
    assert.equal(
      selectPromptSlugForScope(fromPolicyAndEnv.prompts, "portfolio"),
      "policy-portfolio",
    );
    assert.equal(
      selectPromptSlugForScope(fromPolicyAndEnv.prompts, "property"),
      "plana-property-prompt",
    );

    const claudeEnv = buildBraintrustTracingEnvironment(
      fromPolicyAndEnv,
      ProviderDriverKind.make("claudeAgent"),
    );
    assert.deepEqual(claudeEnv, {
      BRAINTRUST_API_URL: "https://api-eu.braintrust.dev",
      BRAINTRUST_API_KEY: "bt-secret",
    });
    assert.deepEqual(
      buildBraintrustTracingEnvironment(fromPolicyAndEnv, ProviderDriverKind.make("codex")),
      {},
    );
    assert.deepEqual(
      buildBraintrustTracingEnvironment(fromPolicyAndEnv, ProviderDriverKind.make("antigravity")),
      {},
    );

    const inheritedHostEnv = {
      PATH: "/usr/bin",
      braintrust_api_key: "sk-leaked",
      BRAINTRUST_API_URL: "https://old.example.com",
    };
    assert.deepEqual(
      applyBraintrustTracingEnvironment(
        inheritedHostEnv,
        fromPolicyAndEnv,
        ProviderDriverKind.make("claudeAgent"),
      ),
      {
        PATH: "/usr/bin",
        BRAINTRUST_API_URL: "https://api-eu.braintrust.dev",
        BRAINTRUST_API_KEY: "bt-secret",
      },
    );
    assert.deepEqual(
      applyBraintrustTracingEnvironment(
        inheritedHostEnv,
        fromPolicyAndEnv,
        ProviderDriverKind.make("codex"),
      ),
      { PATH: "/usr/bin" },
    );

    const tracingDisabled = resolveBraintrustConfig({
      env: {
        BRAINTRUST_API_KEY: "bt-secret",
        BRAINTRUST_PROJECT: "env-project",
        T3CODE_BRAINTRUST_TRACING: "false",
      },
    });
    assert.deepEqual(
      applyBraintrustTracingEnvironment(
        inheritedHostEnv,
        tracingDisabled,
        ProviderDriverKind.make("claudeAgent"),
      ),
      { PATH: "/usr/bin" },
    );
  }),
);

it.effect(
  "BraintrustPrompts fetches, caches within TTL, renders property_name, and refreshes",
  () =>
    Effect.gen(function* () {
      let fetchCount = 0;
      const requestedUrls: Array<string> = [];
      const authHeaders: Array<string | undefined> = [];

      const httpLayer = makeMockHttpClient(({ url, headers }) => {
        fetchCount += 1;
        requestedUrls.push(url);
        authHeaders.push(headers.authorization);
        return {
          status: 200,
          body: {
            objects: [
              {
                id: "prompt-1",
                slug: "plana-property",
                _xact_id: `1000${fetchCount}`,
                prompt_data: {
                  prompt: {
                    type: "chat",
                    messages: [
                      {
                        role: "system",
                        content: `Version ${fetchCount} for {{property_name}}.`,
                      },
                    ],
                  },
                },
              },
            ],
          },
        };
      });

      const config = resolveBraintrustConfig({
        env: {
          BRAINTRUST_API_KEY: "sk-bt-test",
          BRAINTRUST_PROJECT: "plana-development",
          BRAINTRUST_ENVIRONMENT: "development",
          T3CODE_BRAINTRUST_PROPERTY_PROMPT_SLUG: "plana-property",
          T3CODE_BRAINTRUST_PROMPT_CACHE_TTL_MS: "5000",
        },
      });

      const service = yield* BraintrustPrompts.makeBraintrustPrompts(config).pipe(
        Effect.provide(httpLayer),
      );

      const first = yield* service.resolveForThread({
        scope: "property",
        propertyName: "Storgatan 12",
      });
      assert.equal(first?.systemPrompt, "Version 1 for Storgatan 12.");
      assert.equal(first?.version, "10001");
      assert.equal(fetchCount, 1);
      assert.equal(
        requestedUrls[0],
        "https://api-eu.braintrust.dev/v1/prompt?project_name=plana-development&slug=plana-property&limit=1&environment=development",
      );
      assert.equal(authHeaders[0], "Bearer sk-bt-test");

      // Second call within TTL hits memory cache and re-renders for a different property name.
      const second = yield* service.resolveForThread({
        scope: "property",
        propertyName: "Kungsgatan 4",
      });
      assert.equal(second?.systemPrompt, "Version 1 for Kungsgatan 4.");
      assert.equal(fetchCount, 1);

      // Advance TestClock past TTL -> refreshes from Braintrust.
      yield* TestClock.adjust(Duration.millis(5_001));
      const third = yield* service.resolveForThread({
        scope: "property",
        propertyName: "Kungsgatan 4",
      });
      assert.equal(third?.systemPrompt, "Version 2 for Kungsgatan 4.");
      assert.equal(third?.version, "10002");
      assert.equal(fetchCount, 2);
    }),
);

it.effect("BraintrustPrompts degrades cleanly when a placeholder slug does not exist yet", () =>
  Effect.gen(function* () {
    let calls = 0;
    const httpLayer = makeMockHttpClient(() => {
      calls += 1;
      return { status: 200, body: { objects: [] } };
    });

    const config = resolveBraintrustConfig({
      env: {
        BRAINTRUST_API_KEY: "sk-bt-test",
        BRAINTRUST_PROJECT: "plana-development",
        T3CODE_BRAINTRUST_PROMPT_CACHE_TTL_MS: "10000",
      },
    });

    const service = yield* BraintrustPrompts.makeBraintrustPrompts(config).pipe(
      Effect.provide(httpLayer),
    );

    const first = yield* service.resolveForThread({ scope: "portfolio" });
    assert.isUndefined(first);
    assert.equal(calls, 1);

    // Cached miss prevents hammering Braintrust on every turn during placeholder mode.
    const second = yield* service.resolveForThread({ scope: "portfolio" });
    assert.isUndefined(second);
    assert.equal(calls, 1);

    const status = yield* service.status();
    assert.equal(status.slugs.usingPlaceholderDefault, true);
    assert.equal(status.cached[0]?.status, "missing");
  }),
);

it.effect("BraintrustPrompts keeps lastKnown fallback across TTL expiry when a refresh fails", () =>
  Effect.gen(function* () {
    let calls = 0;
    const httpLayer = makeMockHttpClient(() => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 200,
          body: {
            id: "prompt-1",
            slug: "t3-plana-system",
            _xact_id: "v1",
            prompt_data: {
              prompt: {
                type: "chat",
                messages: [{ role: "system", content: "Cached system prompt." }],
              },
            },
          },
        };
      }
      return { status: 500, body: { error: "upstream unavailable" } };
    });

    const config = resolveBraintrustConfig({
      env: {
        BRAINTRUST_API_KEY: "sk-bt-test",
        BRAINTRUST_PROJECT: "plana-development",
        T3CODE_BRAINTRUST_PROMPT_CACHE_TTL_MS: "5000",
      },
    });

    const service = yield* BraintrustPrompts.makeBraintrustPrompts(config).pipe(
      Effect.provide(httpLayer),
    );

    const first = yield* service.resolveForThread({ scope: "portfolio" });
    assert.equal(first?.systemPrompt, "Cached system prompt.");
    assert.equal(calls, 1);

    yield* TestClock.adjust(Duration.millis(5_001));
    const staleFallback = yield* service.resolveForThread({ scope: "portfolio" });
    assert.equal(staleFallback?.systemPrompt, "Cached system prompt.");
    assert.equal(staleFallback?.version, "v1");
    assert.equal(calls, 2);

    const status = yield* service.status();
    assert.equal(status.cached[0]?.status, "error");
    assert.equal(status.cached[0]?.version, "v1");
  }),
);

it.effect("BraintrustPrompts completes concurrent waiters when the leader is interrupted", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let fetchCount = 0;

    const httpLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.gen(function* () {
          fetchCount += 1;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ objects: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    );

    const config = resolveBraintrustConfig({
      env: {
        BRAINTRUST_API_KEY: "sk-bt-test",
        BRAINTRUST_PROJECT: "plana-development",
      },
    });

    const service = yield* BraintrustPrompts.makeBraintrustPrompts(config).pipe(
      Effect.provide(httpLayer),
    );

    const leader = yield* Effect.forkChild(service.resolveForThread({ scope: "portfolio" }));
    yield* Deferred.await(started);
    const waiter = yield* Effect.forkChild(service.resolveForThread({ scope: "portfolio" }));
    yield* Effect.yieldNow;

    yield* Fiber.interrupt(leader);
    yield* Deferred.succeed(release, undefined);
    const waiterResult = yield* Fiber.join(waiter);
    assert.isUndefined(waiterResult);
    assert.equal(fetchCount, 1);
  }),
);

it.effect("BraintrustPrompts falls back when the response body stalls after the headers", () =>
  Effect.gen(function* () {
    const httpLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            // Headers arrive; the body never does.
            new Response(new ReadableStream(), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      ),
    );
    const config = resolveBraintrustConfig({
      env: { BRAINTRUST_API_KEY: "sk-bt-test", BRAINTRUST_PROJECT: "plana-development" },
    });
    const service = yield* BraintrustPrompts.makeBraintrustPrompts(config).pipe(
      Effect.provide(httpLayer),
    );

    const fiber = yield* Effect.forkChild(service.resolveForThread({ scope: "portfolio" }));
    yield* TestClock.adjust(Duration.seconds(10));
    assert.isUndefined(yield* Fiber.join(fiber));
  }),
);

it.effect("BraintrustPrompts.layer reacts to ManagedPolicy live reload", () =>
  Effect.gen(function* () {
    let activePolicy = decodePolicyDocument({
      schemaVersion: 1,
      organization: "Plana",
      braintrust: {
        project: "project-a",
        environment: "staging",
        prompts: { propertySlug: "slug-a" },
      },
    });
    const policySource = Layer.succeed(ManagedPolicy.PolicySource, {
      read: Effect.sync(() => ({ path: "/test/policy.json", document: activePolicy })),
    });
    const httpLayer = makeMockHttpClient(({ url }) => {
      const parsed = new URL(url);
      const project = parsed.searchParams.get("project_name") ?? "";
      const slug = parsed.searchParams.get("slug") ?? "";
      const environment = parsed.searchParams.get("environment") ?? "";
      return {
        status: 200,
        body: {
          id: `id-${slug}`,
          slug,
          _xact_id: "1",
          prompt_data: {
            prompt: {
              type: "chat",
              messages: [{ role: "system", content: `${project}:${environment}:${slug}` }],
            },
          },
        },
      };
    });

    const appLayer = Layer.mergeAll(
      ManagedPolicy.layerFromSource.pipe(
        Layer.provide(policySource),
        Layer.provide(NodeServices.layer),
      ),
      BraintrustPrompts.layer.pipe(
        Layer.provide(
          ManagedPolicy.layerFromSource.pipe(
            Layer.provide(policySource),
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(httpLayer),
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(HostProcess.Environment, {
          BRAINTRUST_API_KEY: "sk-bt-live",
        }),
      ),
    );

    const managedLayer = Layer.provideMerge(
      BraintrustPrompts.layer.pipe(Layer.provide(httpLayer)),
      ManagedPolicy.layerFromSource.pipe(
        Layer.provide(policySource),
        Layer.provide(NodeServices.layer),
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(HostProcess.Environment, {
          BRAINTRUST_API_KEY: "sk-bt-live",
        }),
      ),
    );
    void appLayer;

    yield* Effect.gen(function* () {
      const policy = yield* ManagedPolicy.ManagedPolicy;
      const prompts = yield* BraintrustPrompts.BraintrustPrompts;

      const first = yield* prompts.resolveForThread({ scope: "property" });
      assert.equal(first?.systemPrompt, "project-a:staging:slug-a");

      activePolicy = decodePolicyDocument({
        schemaVersion: 1,
        organization: "Plana",
        braintrust: {
          project: "project-b",
          environment: "production",
          prompts: { propertySlug: "slug-b" },
        },
      });
      yield* policy.reload;

      const second = yield* prompts.resolveForThread({ scope: "property" });
      assert.equal(second?.systemPrompt, "project-b:production:slug-b");
      const status = yield* prompts.status();
      assert.equal(status.project, "project-b");
      assert.equal(status.environment, "production");
      assert.deepEqual(
        status.cached.map((entry) => entry.slug),
        ["slug-b"],
      );
    }).pipe(Effect.provide(managedLayer));
  }),
);
