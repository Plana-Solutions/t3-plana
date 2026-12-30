import {
  EventId,
  ThreadId,
  TurnItemId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type OrchestrationV2ProviderTurn,
  type ServerProvider,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { TraceDriver, TraceSpan } from "@t3tools/contracts/sandbox";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { parseRateTable } from "../usage/usagePricing.ts";
import { ModelResponses } from "./ModelResponses.ts";
import { responseSpans, spanFor } from "./PlanaTracing.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { modelLabel } from "./ProviderDimensions.ts";
import {
  ProviderTurnAnalytics,
  layer,
  providerTurnProperties,
  type ProviderTurnAnalyticsContext,
  type ProviderTurnSegment,
} from "./ProviderUsageAnalytics.ts";

const isTraceSpan = Schema.is(TraceSpan);
const providers = [
  { driver: "codex", models: [{ slug: "gpt-6-sol" }] },
  { driver: "pi", models: [{ slug: "/Users/jane/models/llama.gguf", aliases: ["pi-local"] }] },
  { driver: "claudeAgent", models: [{ slug: "claude-opus-5-5" }, { slug: "claude-haiku-4-5" }] },
  // Antigravity ships models before the bundled manifest lists them.
  {
    driver: "antigravity",
    models: [
      { slug: "gemini-4-neon", aliases: ["antigravity-default"] },
      { slug: "gemini-4-hydrogen" },
    ],
  },
].map(
  ({ driver, models }) =>
    ({
      instanceId: ProviderInstanceId.make(driver),
      driver,
      auth: { status: "authenticated" },
      models: models.map((model) => ({ ...model, isCustom: false })),
    }) as unknown as ServerProvider,
);
const label = (driver: string, model: string) => modelLabel(providers, driver, model);

const at = (ms: number) => DateTime.makeUnsafe(ms);
const complete = (input: number, output: number, extra: Partial<TurnTokenUsage> = {}) =>
  ({
    usageStatus: "complete",
    usageScope: "main_agent",
    hasSubagents: false,
    inputTokens: input,
    outputTokens: output,
    ...extra,
  }) as TurnTokenUsage;

const turn = (
  id: string,
  usage: TurnTokenUsage | undefined,
  status: OrchestrationV2ProviderTurn["status"] = "completed",
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status,
  startedAt: at(1_000),
  completedAt: at(4_000),
  ...(usage === undefined ? {} : { turnTokenUsage: usage }),
});

const context = (
  runId: string,
  segment: ProviderTurnSegment,
  model = "gpt-6-sol",
): ProviderTurnAnalyticsContext => ({
  runId: RunId.make(runId),
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model,
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "priority" },
    ],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  origin: { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
  segment,
});

const settled = (runId: string, childrenRunning = false) => ({
  runId: RunId.make(runId),
  status: "completed" as const,
  completedAt: at(9_000),
  childrenRunning,
});

describe("provider usage reporting", () => {
  it.effect(
    "records one request across a continuation, a child, a replay, and a late child",
    () => {
      const recorded: Array<readonly [string, unknown]> = [];
      const layerTest = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(AnalyticsService.AnalyticsService)({
              record: (event, properties) =>
                Effect.sync(() => {
                  recorded.push([event, properties]);
                  return true;
                }),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const analytics = yield* ProviderTurnAnalytics;
        const root = context("run-a", "initial");
        yield* analytics.runStarted({ runId: RunId.make("run-a"), driver: "codex", context: root });
        const first = { driver: "codex", context: root };
        const firstTurn = turn("root", complete(100, 10, { models: ["gpt-6-sol"] }));
        yield* analytics.turnCompleted({ ...first, providerTurn: firstTurn });
        yield* analytics.turnCompleted({ ...first, providerTurn: firstTurn });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "continuation"),
          providerTurn: turn("goal", complete(50, 5, { models: ["gpt-6-sol"] })),
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          providerTurn: turn("child", complete(20, 2)),
        });
        yield* analytics.runSettled(settled("run-a"));
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          providerTurn: turn("late-child", complete(7, 1)),
        });
        yield* analytics.runSettled(settled("run-a"));
        yield* analytics.runStarted({
          runId: RunId.make("run-b"),
          driver: "codex",
          context: context("run-b", "initial"),
        });
        yield* analytics.runSettled(settled("run-b"));

        const requests = recorded.filter(([event]) => event === "provider.request.completed");
        expect(recorded.filter(([event]) => event === "provider.turn.completed")).toHaveLength(5);
        expect(requests).toHaveLength(2);
        // The whole payload: no run, turn, or thread ids, prompts, or raw model names.
        expect(requests[0]?.[1]).toEqual({
          reportVersion: 2,
          provider: "codex",
          requestKind: "user",
          terminalStatus: "completed",
          lifecycleObserved: true,
          model: "gpt-6-sol",
          effort: "xhigh",
          serviceTier: "fast",
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          scheduled: false,
          subagent: false,
          providerTurns: 2,
          continuations: 1,
          steeringRestarts: 0,
          usageStatus: "complete",
          inputTokens: 150,
          outputTokens: 15,
          nativeChildTurns: 1,
          childUsageStatus: "complete",
          childInputTokens: 20,
          childOutputTokens: 2,
          durationMs: 8_000,
        });
        expect(requests[1]?.[1]).toMatchObject({ providerTurns: 0, usageStatus: "unavailable" });
      }).pipe(Effect.provide(layerTest));
    },
  );

  it("reports catalog models by slug, custom models by driver, and closed efforts only", () => {
    const routed = (model: string, variant: string) =>
      providerTurnProperties(
        {
          driver: "opencode",
          context: {
            modelSelection: {
              instanceId: ProviderInstanceId.make("opencode"),
              model,
              options: [{ id: "variant", value: variant }],
            },
          },
          providerTurn: turn("t", complete(1, 1, { models: [model] })),
        },
        label,
      );
    expect(routed("my-proxy/claude-opus-5-5", "high")).toMatchObject({
      model: "claude-opus-5-5",
      observedModel: "claude-opus-5-5",
      effort: "high",
    });
    const local = routed("ollama/acme-internal", "secret-variant");
    expect(local).toMatchObject({
      model: "custom:opencode",
      observedModel: "custom:opencode",
    });
    expect(local).not.toHaveProperty("effort");
  });
});

it("links Executor tools to their agent turn without exporting private content or identifiers", () => {
  const base = {
    id: EventId.make("private-event"),
    threadId: ThreadId.make("private-thread"),
    runId: RunId.make("private-run"),
    occurredAt: at(4000),
  };
  const payload = turn("private-turn", complete(8, 3));
  const revision = "a".repeat(64);
  const agent = spanFor(
    { ...base, type: "provider-turn.updated", payload },
    "claudeAgent",
    revision,
  );
  const command = (isWorkspacePreparation?: true) =>
    spanFor(
      {
        ...base,
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("setup"),
          threadId: base.threadId,
          runId: base.runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          type: "command_execution",
          isWorkspacePreparation,
          title: null,
          input: "Preparing workspace",
          status: "completed",
          startedAt: at(100),
          completedAt: at(900),
          updatedAt: at(900),
        },
      },
      "claudeAgent",
      revision,
    );
  expect(command(true)).toMatchObject({
    name: "workspace.prepare",
    parentSpanId: agent?.parentSpanId,
  });
  expect(command()).toMatchObject({ name: "tool.command" });
  const tool = spanFor(
    {
      ...base,
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make("private-item"),
        threadId: base.threadId,
        runId: base.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: payload.id,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        toolName: "mcp__executor__private",
        title: "private-title",
        input: { query: "private-input" },
        output: "private-output",
        status: "completed",
        startedAt: at(1500),
        completedAt: at(2500),
        updatedAt: at(2500),
      },
    },
    "claudeAgent",
    revision,
  );
  expect(agent).toMatchObject({ name: "agent.turn", inputTokens: 8, outputTokens: 3 });
  expect(tool).toMatchObject({
    name: "tool.executor",
    parentSpanId: agent?.spanId,
    runHash: agent?.runHash,
  });
  expect(JSON.stringify([agent, tool])).not.toContain("private");
  expect(tool).not.toHaveProperty("tool");
  const calls = new ModelResponses();
  const response = {
    id: "private-response",
    model: "claude-opus-5-5",
    inputTokens: 5,
    outputTokens: 1,
    startedAt: 1100,
    endedAt: 1200,
  };
  calls.observe(payload.id, response);
  calls.observe(payload.id, { ...response, outputTokens: 2 });
  calls.observe(payload.id, {
    ...response,
    id: "private-second",
    inputTokens: 3,
    startedAt: 2600,
    endedAt: 3500,
  });
  const observations = calls.take(payload.id);
  expect(calls.take(payload.id)).toEqual([]);
  const spans = responseSpans(agent!, observations, providers);
  expect(spans).toHaveLength(3);
  expect(spans[0]).toMatchObject({ name: "agent.turn", responseCount: 2 });
  expect(spans[0]).not.toHaveProperty("inputTokens");
  expect(spans[1]).toMatchObject({
    name: "chat",
    model: "claude-opus-5-5",
    parentSpanId: agent?.spanId,
    inputTokens: 5,
    outputTokens: 2,
  });
  expect(spans[2]).toMatchObject({
    start: 2600,
    end: 3500,
    parentSpanId: agent?.spanId,
    inputTokens: 3,
    outputTokens: 1,
  });
  expect(spans.every(isTraceSpan)).toBe(true);
  expect(JSON.stringify(spans)).not.toContain("private");
  expect(
    responseSpans(
      agent!,
      [{ ...observations[0]!, reportedCostUsd: 0.03 }, observations[1]!],
      providers,
    )[1]?.cost,
  ).toEqual({ source: "provider", usd: 0.03 });
  expect(responseSpans(agent!, observations.slice(1), providers)).toEqual([agent]);
  expect(responseSpans({ ...agent!, cachedTokens: 2 }, observations, providers)).toHaveLength(1);
});

it("allocates a Claude turn once across cache writes and reads", () => {
  const model = "claude-haiku-5-5";
  const rates = parseRateTable({
    [model]: {
      input_cost_per_token: 1e-7,
      output_cost_per_token: 5e-7,
      cache_read_input_token_cost: 1e-8,
      cache_creation_input_token_cost: 1.25e-7,
      cache_creation_input_token_cost_above_1hr: 2e-7,
    },
  });
  const agent = spanFor(
    {
      type: "provider-turn.updated",
      id: EventId.make("turn"),
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      occurredAt: at(4000),
      payload: turn(
        "turn",
        complete(131053, 289, {
          models: [model],
          cachedInputTokens: 63266,
          cacheCreationTokens: 67783,
          reportedCostUsd: 0.01433416,
        }),
      ),
    },
    "claudeAgent",
    "a".repeat(64),
    providers,
  )!;
  const responses = [
    {
      model,
      inputTokens: 63268,
      outputTokens: 281,
      cacheCreationTokens: 63266,
      cacheCreation1hTokens: 63266,
      endedAt: 2000,
    },
    {
      model,
      inputTokens: 67785,
      outputTokens: 8,
      cachedInputTokens: 63266,
      cacheCreationTokens: 4517,
      cacheCreation1hTokens: 4517,
      endedAt: 3000,
    },
  ];
  const spans = responseSpans(agent, responses, providers, rates);
  expect(spans).toHaveLength(3);
  expect(spans[0]?.cost).toBeUndefined();
  expect(spans[1]?.cost?.source).toBe("provider_allocated");
  expect(spans[1]?.cost?.usd).toBeCloseTo(0.0127939, 10);
  expect(spans[2]?.cost?.usd).toBeCloseTo(0.00154026, 10);
  expect(spans.reduce((sum, span) => sum + (span.cost?.usd ?? 0), 0)).toBeCloseTo(0.01433416, 12);
  expect(responseSpans(agent, responses, providers, new Map())).toEqual([agent]);
  expect(responseSpans(agent, responses.slice(1), providers, rates)).toEqual([agent]);
});

it("groups runs by thread and prices only attributable turn usage across drivers", () => {
  const event = {
    type: "provider-turn.updated" as const,
    id: EventId.make("event"),
    threadId: ThreadId.make("private-thread"),
    occurredAt: at(4000),
  };
  const trace = (driver: TraceDriver, usage?: TurnTokenUsage, runId = "a") =>
    spanFor(
      {
        ...event,
        runId: RunId.make(runId),
        payload: {
          ...turn("turn", usage),
          model: "claude-sonnet-4-6",
          tokenUsage: {
            usedTokens: 13045,
            inputTokens: 12345,
            outputTokens: 700,
            updatedAt: "2026-01-01T00:00:00Z",
          },
        },
      },
      driver,
      "b".repeat(64),
      providers,
    );
  for (const driver of TraceDriver.literals) {
    const first = trace(
      driver,
      complete(1000, 100, {
        models: ["anthropic/claude-sonnet-4-6"],
        cachedInputTokens: 200,
        cacheCreationTokens: 100,
        reasoningTokens: 30,
        otherUsage: { inputTokens: 12, outputTokens: 3 },
      }),
    );
    expect(isTraceSpan(first)).toBe(true);
    expect(first).toMatchObject({
      driver,
      model: "claude-sonnet-4-6",
      inputTokens: 1000,
      outputTokens: 100,
      cachedTokens: 200,
      cacheCreationTokens: 100,
      reasoningTokens: 30,
      otherInputTokens: 12,
      otherOutputTokens: 3,
    });
    const next = trace(driver, undefined, "b");
    expect(next?.conversationId).toBe(first?.conversationId);
    expect(next?.runHash).not.toBe(first?.runHash);
    expect(next).toMatchObject({ usageStatus: "unavailable" });
    expect(next).not.toHaveProperty("inputTokens");
  }
  expect(trace("antigravity", complete(1, 2, { models: ["gemini-3.8-flash-high"] }))?.model).toBe(
    "gemini-3.8-flash",
  );
  expect(
    trace("claudeAgent", complete(1, 2, { models: ["anthropic/claude-opus-4-6[1m]"] }))?.model,
  ).toBe("claude-opus-4-6");
  for (const models of [
    [],
    ["anthropic/opus"],
    ["gemini-pro-agent"],
    ["private-model"],
    ["antigravity-default"],
    ["gpt-6-sol", "claude-sonnet-4-6"],
  ]) {
    const span = trace("pi", complete(44, 8, { models }));
    expect(span).not.toHaveProperty("model");
    expect(span?.mixedModels).toBe(models.length > 1 ? true : undefined);
  }
  expect(
    trace("codex", complete(1, 2, { usageStatus: "partial", models: ["gpt-6-sol"] })),
  ).not.toHaveProperty("model");
  expect(trace("claudeAgent", complete(1, 2, { localCommand: true }))).not.toHaveProperty(
    "inputTokens",
  );
});
