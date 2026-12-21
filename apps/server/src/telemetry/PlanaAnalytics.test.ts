import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  ThreadId,
  TurnItemId,
  EXECUTOR_HOST,
  EXECUTOR_TRACKER,
  PLANA_ANALYTICS_HEADER,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { makeRemotePolicySource } from "../policy/RemotePolicySource.ts";
import { parseRateTable } from "../usage/usagePricing.ts";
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

const respondWithStatus = (status: number) => (request: HttpClientRequest.HttpClientRequest) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })));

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

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("PlanaAnalytics", (it) => {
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
            makeRemotePolicySource({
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
        Layer.provide(
          Layer.succeed(HostProcess.Environment, { T3CODE_ENVIRONMENT_ID: "env-test" }),
        ),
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
});
