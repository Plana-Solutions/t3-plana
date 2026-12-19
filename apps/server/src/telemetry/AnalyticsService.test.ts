import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  ThreadId,
  TurnItemId,
  EXECUTOR_HOST,
  EXECUTOR_TRACKER,
  type ManagedPolicyDocument,
  PLANA_ANALYTICS_HEADER,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { parseRateTable } from "../usage/usagePricing.ts";
import { getTelemetryIdentity } from "./Identify.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as EventSink from "./EventSink.ts";
import { AgentTraceContext } from "./AgentTraceContext.ts";
import * as PlanaAnalytics from "./PlanaAnalytics.ts";

const decodePlanaBatch = Schema.decodeUnknownEffect(
  Schema.Struct({
    batch: Schema.Array(
      Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
    ),
  }),
);

const testRates = parseRateTable({
  "gpt-6-sol": {
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 0.000001,
    cache_creation_input_token_cost: 0.000003,
    input_cost_per_token_above_200k_tokens: 0.000004,
  },
});
const analyticsLayer = AnalyticsService.layer.pipe(
  Layer.provide([
    EventSink.layerPostHog,
    Layer.succeed(AnalyticsService.ModelRates, {
      prepareRates: Effect.void,
      cachedRates: Effect.succeed(testRates),
    }),
  ]),
);

interface RecordedBatchRequest {
  readonly path: string;
  readonly body: {
    readonly batch?: ReadonlyArray<{
      readonly event?: string;
      readonly properties?: {
        readonly index?: number;
        readonly clientType?: string;
        readonly serverOs?: string;
        readonly serverArch?: string;
        readonly serverAppVersion?: string;
        readonly serverMode?: string;
        readonly t3CodeVersion?: string;
        readonly wsl?: string;
        readonly serverWslDistro?: string;
      };
    }>;
  } | null;
}

interface RecordedBatchBody {
  readonly batch: ReadonlyArray<{
    readonly event?: string;
    readonly properties?: {
      readonly index?: number;
      readonly clientType?: string;
      readonly serverOs?: string;
      readonly serverArch?: string;
      readonly serverAppVersion?: string;
      readonly serverMode?: string;
      readonly t3CodeVersion?: string;
      readonly wsl?: string;
      readonly serverWslDistro?: string;
    };
  }>;
}

const SentBatch = Schema.fromJsonString(
  Schema.Struct({
    batch: Schema.Array(
      Schema.Struct({
        uuid: Schema.String,
        event: Schema.String,
        distinct_id: Schema.String,
        properties: Schema.Struct({
          telemetryChannel: Schema.String,
          installId: Schema.optionalKey(Schema.String),
          serverOs: Schema.optionalKey(Schema.String),
          ownerSource: Schema.optionalKey(Schema.String),
          observedBy: Schema.optionalKey(Schema.String),
        }),
      }),
    ),
  }),
);
const decodeSentBatch = Schema.decodeEffect(SentBatch);
type SentEvent = (typeof SentBatch.Type)["batch"][number];
type Respond = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const respondWithStatus =
  (status: number): Respond =>
  (request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })));

const recordTwentyEvents = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  for (let index = 0; index < 20; index += 1) {
    yield* analytics.record("test.retry", { index });
  }
});

const analyticsLayerWith = (
  client: HttpClient.HttpClient,
  policy?: ManagedPolicyDocument,
  telemetryEnv: { readonly T3CODE_TELEMETRY_ENABLED?: boolean } = {
    T3CODE_TELEMETRY_ENABLED: true,
  },
) =>
  analyticsLayer.pipe(
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-telemetry-retry-" }),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ...telemetryEnv,
          T3CODE_TELEMETRY_KEY: "phc_test_key",
          T3CODE_TELEMETRY_HOST: "http://localhost",
        }),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.Architecture, "x64"),
        Layer.succeed(HttpClient.HttpClient, client),
        ManagedPolicy.layerTest(policy),
      ),
    ),
  );

/**
 * Runs `record` (20 events by default), then lets `minutes` of background
 * flushes run against a client that answers every send with `respond`.
 * Returns the sent batches.
 */
const sendFor = (
  minutes: number,
  respond: Respond,
  record: Effect.Effect<
    void,
    never,
    AnalyticsService.AnalyticsService | Effect.Services<typeof getTelemetryIdentity>
  > = recordTwentyEvents,
  policy?: ManagedPolicyDocument,
  telemetryEnv?: Parameters<typeof analyticsLayerWith>[2],
) =>
  Effect.gen(function* () {
    const batches: Array<ReadonlyArray<SentEvent>> = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag === "Uint8Array") {
          const body = yield* decodeSentBatch(new TextDecoder().decode(request.body.body)).pipe(
            Effect.orDie,
          );
          batches.push(body.batch);
        }
        return yield* respond(request);
      }),
    );
    const runtimeLayer = analyticsLayerWith(client, policy, telemetryEnv);

    yield* Effect.gen(function* () {
      yield* record;
      for (let second = 0; second < minutes * 60; second += 1) {
        yield* TestClock.adjust("1 second");
      }
    }).pipe(Effect.provide(runtimeLayer));
    return batches;
  });

const testTurn = {
  usageStatus: "complete",
  usageScope: "main_agent",
  hasSubagents: false,
  models: ["gpt-6-sol"],
  inputTokens: 100,
  cachedInputTokens: 30,
  cacheCreationTokens: 10,
  outputTokens: 20,
  reasoningTokens: 5,
} as const;

it("leaves incomplete, ambiguous or unknown spend unpriced and never sends arbitrary models", () => {
  const context = { projectToken: "test", userId: "owner", organizationId: "org" };
  for (const turn of [
    undefined,
    { ...testTurn, usageStatus: "partial" as const },
    { ...testTurn, cachedInputTokens: 100 },
    { ...testTurn, inputTokens: 240_000 },
    { ...testTurn, models: ["private-model"] },
    { ...testTurn, models: ["gpt-6-sol", "private-model"] },
    { ...testTurn, localCommand: true },
  ]) {
    const event = PlanaAnalytics.projectEvent(
      context,
      "provider.request.completed",
      {
        requestKind: "user",
        terminalStatus: "failed",
        usageStatus: "complete",
        providerTurns: 1,
        provider: "private-driver",
        observedModel: "private-model",
      },
      { turns: [turn] },
      testRates,
    );
    expect(event).toMatchObject({
      event: "chat_reply_incomplete",
      properties: { cost_source: "unpriced", provider: "unknown" },
    });
    expect(event?.properties).not.toHaveProperty("estimated_cost_usd");
    assert.notInclude(JSON.stringify(event), "private");
  }
});

it("scopes shared projects by organization, app, desk and case and skips ambiguous links", () => {
  const link = { tracker: EXECUTOR_TRACKER, host: EXECUTOR_HOST, scope: "app/desk", key: "7" };
  const other = { ...link, scope: "app/other" };
  assert.isUndefined(PlanaAnalytics.linkedProject([link, other]));
  const projectId = (organizationId: string, userId: string, issue = link) =>
    PlanaAnalytics.projectEvent(
      { projectToken: "test", organizationId, userId },
      "client.thread.started",
      undefined,
      { project: PlanaAnalytics.linkedProject([issue]) },
      testRates,
    )?.properties.project_id;
  assert.equal(projectId("one", "a"), projectId("one", "b"));
  assert.notEqual(projectId("one", "a"), projectId("two", "a"));
  assert.notEqual(projectId("one", "a"), projectId("one", "a", other));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService test", (it) => {
  it.effect("only sends approved Plana fields to EU under the current relay membership", () =>
    Effect.gen(function* () {
      const projectToken = "phc_0123456789abcdef";
      const userId = "1".repeat(64);
      const organizationId = "2".repeat(64);
      const binding = { projectToken, userId, organizationId, reportingId: "4".repeat(64) };
      let header = "invalid";
      let denied = false;
      const fetchPolicy: typeof globalThis.fetch = async () => {
        const headers = { [PLANA_ANALYTICS_HEADER]: header, etag: '"v1"' };
        return denied
          ? Response.json(
              { schemaVersion: 1, organization: "Acme", limits: { telemetry: false } },
              { headers },
            )
          : header === "invalid"
            ? Response.json({ schemaVersion: 1, organization: "Acme" }, { headers })
            : new Response(null, { status: 304, headers });
      };
      const policyLayer = ManagedPolicy.layerFromSource.pipe(
        Layer.provide(
          Layer.effect(
            ManagedPolicy.PolicySource,
            ManagedPolicy.makeRemotePolicySource({
              url: "https://relay.example/v1/host/policy",
              resolveHeaders: () => Effect.succeed({}),
            }),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchPolicy)),
      );
      const sent: Array<{ url: string; body: unknown }> = [];
      const client = HttpClient.make((request) => {
        if (request.body._tag === "Uint8Array") {
          sent.push({
            url: request.url,
            body: JSON.parse(new TextDecoder().decode(request.body.body)),
          });
        }
        return respondWithStatus(sent.length === 1 ? 503 : 200)(request);
      });
      const runtime = analyticsLayer.pipe(
        Layer.provideMerge(policyLayer),
        Layer.provide(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "plana-analytics-" }),
        ),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: true })),
        ),
        Layer.provide(Layer.succeed(HostProcess.Environment, { T3CODE_RELAY_POLICY: "1" })),
      );
      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        const policy = yield* ManagedPolicy.ManagedPolicy;
        const availability = yield* analytics.feedbackAvailability!.pipe(
          Stream.toQueue({ capacity: 4 }),
        );
        assert.isUndefined(yield* Queue.take(availability));
        // A socket that closes before the first live binding must leave no pending events.
        yield* Effect.scoped(PlanaAnalytics.trackWorkspace(analytics).pipe(Effect.flatten));
        const queued = yield* Deferred.make<void>();
        const ready = yield* PlanaAnalytics.trackWorkspace({
          ...analytics,
          get planaBinding() {
            return analytics.planaBinding ?? null;
          },
          record: (...args) =>
            analytics
              .record(...args)
              .pipe(
                Effect.tap((ok) =>
                  ok && args[0] === "plana.workspace_ready"
                    ? Deferred.succeed(queued, undefined)
                    : Effect.void,
                ),
              ),
        });
        yield* Effect.all([ready, ready], { concurrency: "unbounded" });
        assert.isFalse(yield* analytics.record("client.turn.requested"));
        header = JSON.stringify(binding);
        yield* policy.reload;
        const initialScope = yield* Queue.take(availability);
        assert.isString(initialScope);
        yield* Deferred.await(queued);
        yield* ready;
        yield* analytics.flush;
        expect(sent[0]?.body).toMatchObject({
          batch: [{ event: "workspace_authenticated" }, { event: "workspace_ready" }],
        });
        // Both the failed batch and new buffered events belong to the old assignment.
        const stale = analytics.planaBinding ?? null;
        assert.isTrue(yield* analytics.record("client.turn.requested"));
        header = JSON.stringify({ ...binding, reportingId: "5".repeat(64) });
        yield* policy.reload;
        const staleScope = yield* analytics.feedbackScope!;
        assert.isString(staleScope);
        assert.isTrue(yield* analytics.record("client.turn.requested"));
        header = JSON.stringify(binding);
        yield* policy.reload;
        yield* analytics.flush;
        assert.equal(sent.length, 1);
        const nextReady = yield* PlanaAnalytics.trackWorkspace(analytics);
        yield* Effect.all([nextReady, nextReady], { concurrency: "unbounded" });
        yield* policy.reload;
        assert.isFalse(
          yield* analytics.record("agent.feedback", { text: "private" }, { anonymous: true }),
        );
        assert.isFalse(yield* analytics.record("future.event", { text: "private" }));
        const question = { threadId: "private thread", messageId: "private message" };
        const item = { desk: "private desk", key: "private case" };
        const project = { app: "private", ...item };
        const receipt = {
          ...item,
          assessmentId: "private assessment",
          revision: 1,
          persisted: true,
          sourceQuestion: question,
        };
        const call = (name: string, structuredContent: unknown, isError = false) =>
          PlanaAnalytics.toolCompleted(
            analytics,
            { pageTool: "private.show_case", name: `private.${name}`, arguments: {} },
            { content: [], structuredContent, isError },
            analytics.planaBinding ?? null,
          );
        assert.isTrue(yield* call("cases.create", item));
        assert.isTrue(
          yield* analytics.record("client.turn.requested", {}, { plana: { question } }),
        );
        const request = {
          requestKind: "user",
          terminalStatus: "completed",
          durationMs: 123,
          provider: "codex",
          observedModel: "gpt-6-sol",
          usageStatus: "complete",
          providerTurns: 1,
          inputTokens: 100,
          outputTokens: 20,
          prompt: "private",
          estimated_cost_usd: 1000,
        };
        const plana = { question, project, runId: "private run", turns: [testTurn] };
        assert.isFalse(
          yield* analytics.record("provider.request.completed", request, {
            plana: { ...plana, binding: stale },
          }),
        );
        assert.isTrue(yield* analytics.record("provider.request.completed", request, { plana }));
        assert.isFalse(yield* call("assessments.save", receipt, true));
        assert.isFalse(yield* call("assessments.save", { ...receipt, persisted: false }));
        assert.isTrue(yield* call("assessments.save", receipt));
        assert.isFalse(
          yield* call("assessments.recordOutcome", { ...receipt, outcome: { active_minutes: 42 } }),
        );
        assert.isFalse(
          yield* call("assessments.recordOutcome", {
            ...receipt,
            confirmed: true,
            outcome: { notes: "private" },
          }),
        );
        assert.isFalse(
          yield* call("assessments.recordOutcome", {
            ...receipt,
            confirmed: true,
            outcome: { tenant_notified_on: "2026-02-31" },
          }),
        );
        assert.isTrue(
          yield* call("assessments.recordOutcome", {
            ...receipt,
            revision: 2,
            confirmed: true,
            outcome: { active_minutes: 42, tenant_notified_on: "2026-03-01", notes: "private" },
          }),
        );
        assert.isTrue(yield* PlanaAnalytics.pageVisited(analytics, { _tag: "case", ...project }));
        yield* analytics.flush;
        const feedback = {
          category: "idea",
          message: "Tack!",
          page: "app",
          version: "1.0",
        } as const;
        const submit = analytics.submitFeedback!;
        const feedbackScope = yield* analytics.feedbackScope!;
        assert.equal(feedbackScope, initialScope);
        assert.isFalse(yield* submit({ ...feedback, feedbackScope: staleScope! }));
        assert.isTrue(yield* submit({ ...feedback, feedbackScope: feedbackScope! }));
        expect(sent[2]?.body).toMatchObject({
          api_key: projectToken,
          batch: [{ event: "plana_feedback_submitted", properties: feedback }],
        });
        const surveyId = "01a27931-c47f-0000-a9d0-83fad31edfdc";
        header = JSON.stringify({ ...binding, surveyId });
        yield* policy.reload;
        const answer = {
          threadId: ThreadId.make("private-thread"),
          runId: "private-run",
          itemId: TurnItemId.make("private-item"),
        };
        const deliveries: number[] = [];
        const sendAnswer = submit({ ...feedback, answer }).pipe(
          Effect.provideService(AgentTraceContext, {
            request: () => undefined,
            feedback: (threadId, runId, comment) => {
              assert.deepEqual(
                [threadId, runId, comment],
                [answer.threadId, answer.runId, feedback.message],
              );
              return {
                traceId: "a".repeat(32),
                submit: Effect.sync(() => {
                  deliveries.push(sent.length);
                }),
              };
            },
          }),
        );
        assert.isTrue(yield* sendAnswer);
        assert.deepEqual(deliveries, [4]);
        assert.notInclude(JSON.stringify(sent[3]?.body), "private-");
        expect(sent[3]?.body).toMatchObject({
          batch: [
            {
              event: "survey sent",
              properties: {
                $survey_id: surveyId,
                $survey_completed: true,
                answer_id: expect.stringMatching(/^[0-9a-f]{64}$/),
                $ai_trace_id: "a".repeat(32),
                "$survey_response_1e65c10d-ca04-4fb9-878d-c05d064e22d7": "Tack!",
              },
            },
          ],
        });
        denied = true;
        yield* policy.reload;
        assert.isUndefined(yield* analytics.feedbackScope!);
        assert.isFalse(yield* sendAnswer);
        assert.deepEqual(deliveries, [4]);
        assert.isFalse(yield* analytics.record("client.turn.requested"));
      }).pipe(Effect.provide(runtime));
      assert.equal(sent.length, 4);
      assert.equal(sent[1]?.url, "https://eu.i.posthog.com/batch/");
      const body = yield* decodePlanaBatch(sent[1]?.body);
      const projectId = body.batch[2]?.properties.project_id;
      const questionId = body.batch[3]?.properties.question_id;
      const assessmentId = body.batch[5]?.properties.assessment_id;
      for (const value of [projectId, questionId, assessmentId, body.batch[4]?.properties.run_id]) {
        expect(value).toMatch(/^[a-f0-9]{64}$/u);
      }
      for (const event of body.batch) expect(event.properties.schema_version).toBe(1);
      expect(sent[1]?.body).toMatchObject({
        api_key: projectToken,
        batch: [
          { event: "workspace_authenticated", distinct_id: userId },
          { event: "workspace_ready", distinct_id: userId },
          { event: "case_created" },
          { event: "chat_message_sent" },
          {
            event: "chat_reply_completed",
            distinct_id: userId,
            properties: {
              organization_id: organizationId,
              reporting_id: binding.reportingId,
              durationMs: 123,
              provider: "codex",
              model: "gpt-6-sol",
              project_id: projectId,
              question_id: questionId,
              cost_scope: "main_agent",
              cost_source: "estimated",
              estimated_cost_usd: expect.closeTo(0.00038, 9),
              $process_person_profile: false,
            },
          },
          {
            event: "assessment_saved",
            properties: {
              project_id: projectId,
              question_id: questionId,
              assessment_id: assessmentId,
            },
          },
          {
            event: "assessment_outcome_recorded",
            properties: {
              assessment_id: assessmentId,
              revision: 2,
              active_minutes: 42,
              tenant_notified_on: "2026-03-01",
            },
          },
          { event: "case_opened", properties: { project_id: projectId } },
        ],
      });
      assert.notInclude(JSON.stringify(sent), "private");
      assert.notInclude(JSON.stringify(sent), "installId");
    }),
  );

  it.effect("waits for desktop shell consent and honors a late telemetry opt-out", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
      const batches = yield* sendFor(
        0,
        respondWithStatus(204),
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.before-discovery");
          yield* analytics.flush;
          env.T3CODE_TELEMETRY_ENABLED = "false";
          delete env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
          yield* analytics.record("test.opted-out");
          yield* analytics.flush;
          env.T3CODE_TELEMETRY_ENABLED = "true";
          yield* analytics.record("test.allowed");
          yield* analytics.flush;
        }),
      ).pipe(Effect.provideService(HostProcess.Environment, env));
      assert.deepEqual(
        batches.flat().map((event) => event.event),
        ["test.allowed"],
      );
    }),
  );

  it.effect("sends nothing while DO_NOT_TRACK is set", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { DO_NOT_TRACK: "1" };
      const batches = yield* sendFor(
        0,
        respondWithStatus(204),
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.do-not-track");
          yield* analytics.flush;
          env.DO_NOT_TRACK = "0";
          yield* analytics.record("test.allowed");
          yield* analytics.flush;
        }),
      ).pipe(Effect.provideService(HostProcess.Environment, env));
      assert.deepEqual(
        batches.flat().map((event) => event.event),
        ["test.allowed"],
      );
    }),
  );

  it.effect("sends an anonymous event under its own id and without the install id", () =>
    Effect.gen(function* () {
      const batches = yield* sendFor(
        0,
        respondWithStatus(204),
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.linked");
          yield* analytics.record("test.anonymous", {}, { anonymous: true });
          yield* analytics.flush;
        }),
      );
      assert.equal(batches.length, 2);
      const [linked, anonymous] = batches.map(([event]) => event);

      assert.isDefined(linked?.properties.installId);
      assert.isDefined(linked?.properties.serverOs);
      assert.equal(anonymous?.distinct_id, anonymous?.uuid);
      assert.notEqual(anonymous?.distinct_id, linked?.distinct_id);
      assert.isUndefined(anonymous?.properties.installId);
      assert.isUndefined(anonymous?.properties.serverOs);
    }),
  );

  it.effect(
    "sends nothing when a managed policy turns telemetry off, despite the environment",
    () =>
      Effect.gen(function* () {
        const policy = { schemaVersion: 1, organization: "Example Corp" } as const;
        const allowed = yield* sendFor(1, respondWithStatus(204), recordTwentyEvents, {
          ...policy,
          limits: { telemetry: true },
        });
        assert.equal(allowed.length, 1);
        const denied = yield* sendFor(1, respondWithStatus(204), recordTwentyEvents, {
          ...policy,
          limits: { telemetry: false },
        });
        assert.deepEqual(denied, []);
      }),
  );

  it.effect("shutdown stops waiting for a telemetry endpoint that never answers", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        analyticsLayerWith(HttpClient.make(() => Effect.never)),
        scope,
      );
      yield* recordTwentyEvents.pipe(Effect.provide(context));

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);
    }),
  );

  it.effect("flush drains all buffered events across multiple batches", () =>
    Effect.gen(function* () {
      const capturedRequests: Array<RecordedBatchRequest> = [];
      const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-base-",
      });

      const layerTelemetry = analyticsLayer.pipe(Layer.provideMerge(layerServerConfig));
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: true,
          T3CODE_TELEMETRY_KEY: "phc_test_key",
          T3CODE_TELEMETRY_HOST: "http://localhost",
          T3CODE_TELEMETRY_FLUSH_BATCH_SIZE: 20,
          // A name its user chose; only the family may leave the machine.
          WSL_DISTRO_NAME: "Acme-Client-Secret-Ubuntu",
        }),
      );
      const layerBatchServer = HttpServer.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.method !== "POST") {
            return HttpServerResponse.empty({ status: 404 });
          }

          const payload = yield* request.json.pipe(
            Effect.map((body) => body as RecordedBatchRequest["body"]),
            Effect.orElseSucceed(() => null),
          );

          capturedRequests.push({ path: request.url, body: payload });

          return HttpServerResponse.jsonUnsafe({});
        }),
      );
      const layerRuntime = layerTelemetry.pipe(
        Layer.provide(layerConfig),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            ManagedPolicy.layerTest(),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      );

      yield* Effect.gen(function* () {
        yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
        const { distinctId } = yield* getTelemetryIdentity;
        assert.equal(distinctId !== null, true);
        const analytics = yield* AnalyticsService.AnalyticsService;

        for (let index = 0; index < 45; index += 1) {
          yield* analytics.record("test.flush.drain", { index });
        }

        yield* analytics.flush;
      }).pipe(Effect.provide(layerRuntime));

      const batchRequests = capturedRequests.filter(
        (request): request is RecordedBatchRequest & { readonly body: RecordedBatchBody } =>
          Array.isArray(request.body?.batch),
      );
      assert.equal(batchRequests.length, 3);
      assert.equal(
        batchRequests.every(
          (request) => request.path.endsWith("/batch/") || request.path.endsWith("/batch"),
        ),
        true,
      );
      const deliveredIndexes = batchRequests.flatMap((request) =>
        request.body.batch
          .filter((event) => event.event === "test.flush.drain")
          .map((event) => event.properties?.index)
          .filter((index): index is number => typeof index === "number"),
      );

      const sorted = deliveredIndexes.toSorted((a, b) => a - b);
      assert.equal(sorted.length, 45);
      assert.deepEqual(
        sorted,
        Array.from({ length: 45 }, (_, index) => index),
      );
      assert.equal(
        batchRequests.every((request) =>
          request.body.batch.every((event) => event.properties?.clientType === "cli-web-client"),
        ),
        true,
      );
      assert.equal(
        batchRequests.every((request) =>
          request.body.batch.every(
            (event) =>
              event.properties?.serverOs === "Linux" &&
              event.properties.serverArch === "arm64" &&
              event.properties.serverAppVersion === event.properties.t3CodeVersion &&
              event.properties.serverMode === "web" &&
              event.properties.wsl === "other" &&
              event.properties.serverWslDistro === "other",
          ),
        ),
        true,
      );
      assert.equal(JSON.stringify(batchRequests).includes("Acme-Client-Secret-Ubuntu"), false);
    }),
  );

  it.effect("does not send batch requests when telemetry is disabled", () =>
    Effect.gen(function* () {
      const capturedPaths: Array<string> = [];
      const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-disabled-",
      });
      const layerTelemetry = analyticsLayer.pipe(Layer.provideMerge(layerServerConfig));
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: false,
          T3CODE_TELEMETRY_KEY: "phc_test_key",
          T3CODE_TELEMETRY_HOST: "http://localhost",
        }),
      );
      const layerBatchServer = HttpServer.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          capturedPaths.push(request.url);
          return HttpServerResponse.jsonUnsafe({});
        }),
      );
      const layerRuntime = layerTelemetry.pipe(
        Layer.provide(layerConfig),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            ManagedPolicy.layerTest(),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      );

      yield* Effect.gen(function* () {
        yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
        const analytics = yield* AnalyticsService.AnalyticsService;
        yield* analytics.record("test.disabled", { index: 1 });
        yield* analytics.flush;
      }).pipe(Effect.provide(layerRuntime));

      assert.deepEqual(capturedPaths, []);
    }),
  );
});
