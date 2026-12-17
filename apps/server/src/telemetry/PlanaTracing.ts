import {
  agentTraceRevisionFor,
  allowsTraceRevision,
  type ServerProvider,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import packageJson from "../../package.json" with { type: "json" };
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  TraceDriver,
  TraceModel,
  TraceTool,
  tracePath,
  traceBatchSize,
  TraceSpan,
} from "@t3tools/contracts/sandbox";
import { agentTraceId, hashTelemetryId } from "@t3tools/shared/telemetryId";
import { AgentTraceContext } from "./AgentTraceContext.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Schema from "effect/Schema";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { allowedFor as tracingAllowed } from "../cloud/relayTracing.ts";
import { antigravityRateModel } from "../provider/Drivers/antigravityUsageReader.ts";
import * as OtlpExportFailures from "../observability/OtlpExportFailures.ts";
import { ModelResponses, ResponseObservers } from "./ModelResponses.ts";
import type { ProviderModelResponse } from "@t3tools/provider-core/server/ProviderAdapter";
import { scrubFeedbackText } from "../feedback/scrubFeedback.ts";
import { priceUsage, type RateTable } from "../usage/usagePricing.ts";
import { UsageService } from "../usage/UsageService.ts";
import { modelLabel } from "./ProviderDimensions.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";

const isTraceDriver = Schema.is(TraceDriver);
const isTraceModel = Schema.is(TraceModel);
const traceDriver = (driver: string) => (isTraceDriver(driver) ? driver : "other");
const dropped = Metric.counter("t3_agent_trace_queue_dropped_total", { incremental: true });

// Family aliases can change generations. An estimate needs a specific model.
const unpriced = new Set([
  "auto",
  "default",
  "antigravity-default",
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "gemini-pro-agent",
]);

function priceModel(providers: readonly ServerProvider[], driver: TraceDriver, observed: string) {
  const name = observed.slice(observed.lastIndexOf("/") + 1).replace(/\[1m\]$/u, "");
  if (unpriced.has(name)) return;
  const label = modelLabel(providers, driver, name);
  if (!isTraceModel(label) || unpriced.has(label)) return;
  return label.startsWith("gemini-") ? antigravityRateModel(label) : label;
}

function turnUsage(
  turn: OrchestrationV2ProviderTurn,
  driver: TraceDriver,
  providers: readonly ServerProvider[],
) {
  const usage = turn.turnTokenUsage;
  if (usage?.localCommand) return {};
  const models = new Set(usage?.models);
  const observed = models.size === 1 ? models.values().next().value : undefined;
  const model =
    usage?.usageStatus === "complete" && observed
      ? priceModel(providers, driver, observed)
      : undefined;
  // Context-window snapshots can include earlier turns. Only charge provider-reported turn deltas.
  return {
    usageStatus: usage?.usageStatus ?? "unavailable",
    ...(models.size > 1 ? { mixedModels: true } : {}),
    ...(model ? { model } : {}),
    ...(usage?.usageStatus === "complete" &&
      usage.reportedCostUsd !== undefined && {
        cost: { source: "provider" as const, usd: usage.reportedCostUsd },
      }),
    ...(usage?.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage?.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage?.cachedInputTokens === undefined ? {} : { cachedTokens: usage.cachedInputTokens }),
    ...(usage?.cacheCreationTokens === undefined
      ? {}
      : { cacheCreationTokens: usage.cacheCreationTokens }),
    ...(usage?.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
    ...(usage?.otherUsage
      ? {
          otherInputTokens: usage.otherUsage.inputTokens,
          otherOutputTokens: usage.otherUsage.outputTokens,
        }
      : {}),
  };
}

const isTraceTool = Schema.is(TraceTool);
function toolDetails(item: OrchestrationV2TurnItem) {
  if (item.type === "command_execution" && item.exitCode !== undefined)
    return { exitCode: item.exitCode };
  if (item.type === "error") return { failure: item.failure.class };
  if (item.type !== "dynamic_tool" || !item.toolName) return {};
  const name =
    tool(item) === "tool.executor"
      ? "executor." + item.toolName.replace(/^mcp__executor__/u, "")
      : item.toolName;
  return isTraceTool(name) ? { tool: name } : {};
}

function tool(item: OrchestrationV2TurnItem): TraceSpan["name"] | undefined {
  switch (item.type) {
    case "error":
      return "agent.error";
    case "compaction":
      return "agent.compaction";
    case "dynamic_tool":
      if (item.toolSource?.key === "mcp:executor" || item.toolName?.startsWith("mcp__executor__"))
        return "tool.executor";
      return item.toolSource?.key.startsWith("mcp:") || item.toolName?.startsWith("mcp__")
        ? "tool.mcp"
        : "tool.other";
    case "command_execution":
      return item.isWorkspacePreparation ? "workspace.prepare" : "tool.command";
    case "file_change":
      return "tool.file";
    case "web_search":
    case "file_search":
      return "tool.search";
    default:
      return undefined;
  }
}

const traceFor = (revision: string, runId: string) => {
  const runHash = hashTelemetryId(runId);
  const traceId = agentTraceId(revision, runHash);
  const spanId = (kind: string, key: string) =>
    hashTelemetryId(traceId + ":" + kind + ":" + key).slice(0, 16);
  return { runHash, traceId, spanId };
};

const isTraceEvent = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" ||
  event.type === "provider-turn.updated" ||
  event.type === "turn-item.updated" ||
  event.type === "subagent.updated";

function traceRunId(event: OrchestrationV2DomainEvent) {
  if (event.type === "message.updated") return event.payload.runId;
  if (!isTraceEvent(event)) return;
  if (event.type === "run.updated") return event.payload.id;
  return event.type === "provider-turn.updated" ? event.runId : event.payload.runId;
}

// Build spans from committed lifecycle events. Raw agent OTLP can include account identifiers,
// shell commands and tool output even when a provider's prompt logging is off.
export function spanFor(
  event: OrchestrationV2DomainEvent,
  driver: TraceSpan["driver"],
  revision: string,
  providers: readonly ServerProvider[] = [],
): TraceSpan | undefined {
  if (!isTraceEvent(event)) return;
  const { status, startedAt, completedAt, id } = event.payload;
  if (
    !completedAt ||
    !startedAt ||
    (status !== "completed" &&
      status !== "failed" &&
      status !== "cancelled" &&
      status !== "interrupted")
  )
    return;
  const runId = traceRunId(event);
  if (!runId) return;
  const name =
    event.type === "run.updated"
      ? "t3.run"
      : event.type === "provider-turn.updated"
        ? "agent.turn"
        : event.type === "subagent.updated"
          ? "agent.subagent"
          : tool(event.payload);
  if (!name) return;
  const { runHash, spanId } = traceFor(revision, runId);
  const parentTurn = event.type === "turn-item.updated" ? event.payload.providerTurnId : undefined;

  return {
    revision,
    driver,
    runHash,
    conversationId: hashTelemetryId(event.threadId),
    name,
    status,
    spanId: spanId(name, id),
    ...(name === "t3.run"
      ? {}
      : { parentSpanId: parentTurn ? spanId("agent.turn", parentTurn) : spanId("t3.run", runId) }),
    start: DateTime.toEpochMillis(startedAt),
    end: DateTime.toEpochMillis(completedAt),
    ...(event.type === "turn-item.updated" ? toolDetails(event.payload) : {}),
    ...(event.type === "provider-turn.updated" ? turnUsage(event.payload, driver, providers) : {}),
  };
}

// Some SDKs only price the whole turn. Weight its cost by T3's per-request rates,
// including context tiers and cache lifetimes. Keep the turn intact if a rate is missing.
function responseCosts(
  turn: TraceSpan,
  responses: readonly ProviderModelResponse[],
  rates: RateTable,
) {
  if (!turn.cost)
    return responses.map(({ reportedCostUsd: usd }) =>
      usd !== undefined && Number.isFinite(usd) && usd >= 0
        ? { source: "provider" as const, usd }
        : undefined,
    );
  if (responses.length === 1) return [turn.cost];
  const weights: number[] = [];
  let total = 0;
  for (const response of responses) {
    const model = response.model ?? turn.model;
    if (!model) return;
    const cachedInputTokens = response.cachedInputTokens ?? 0;
    const cacheCreationTokens = response.cacheCreationTokens ?? 0;
    const uncachedInputTokens = response.inputTokens - cachedInputTokens - cacheCreationTokens;
    if (uncachedInputTokens < 0) return;
    const priced = priceUsage(rates, {
      model,
      speed: "standard",
      reportedCostUsd: null,
      ...(response.cacheCreation1hTokens !== undefined && {
        cacheCreation1hTokens: response.cacheCreation1hTokens,
      }),
      totals: {
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens: response.outputTokens,
        reasoningTokens: response.reasoningTokens ?? 0,
      },
    });
    if (priced.costSource === "unpriced") return;
    weights.push(priced.costUsd);
    total += priced.costUsd;
  }
  if (total <= 0 || !Number.isFinite(total)) return;
  const amount = turn.cost.usd;
  return weights.map((weight) => ({
    source: "provider_allocated" as const,
    usd: amount * (weight / total),
  }));
}

// Only replace the turn ledger when all billable totals reconcile. A missing stream event
// must not silently lower the price, or charge both the turn and its responses.
export function responseSpans(
  turn: TraceSpan,
  responses: readonly ProviderModelResponse[],
  providers: readonly ServerProvider[],
  rates: RateTable = new Map(),
): TraceSpan[] {
  if (!responses.length || turn.usageStatus !== "complete") return [turn];
  const sum = (
    field: "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationTokens",
  ) => responses.reduce((total, response) => total + (response[field] ?? 0), 0);
  if (
    sum("inputTokens") !== turn.inputTokens ||
    sum("outputTokens") !== turn.outputTokens ||
    sum("cachedInputTokens") !== (turn.cachedTokens ?? 0) ||
    sum("cacheCreationTokens") !== (turn.cacheCreationTokens ?? 0)
  )
    return [turn];
  const costs = responseCosts(turn, responses, rates);
  if (!costs) return [turn];
  const parent: TraceSpan = {
    revision: turn.revision,
    driver: turn.driver,
    runHash: turn.runHash,
    conversationId: turn.conversationId,
    spanId: turn.spanId,
    ...(turn.parentSpanId && { parentSpanId: turn.parentSpanId }),
    name: turn.name,
    start: turn.start,
    end: turn.end,
    status: turn.status,
    usageStatus: turn.usageStatus,
    responseCount: responses.length,
    ...(turn.otherInputTokens !== undefined && { otherInputTokens: turn.otherInputTokens }),
    ...(turn.otherOutputTokens !== undefined && { otherOutputTokens: turn.otherOutputTokens }),
    ...(turn.reasoningTokens !== undefined && { reasoningTokens: turn.reasoningTokens }),
    ...(turn.mixedModels && { mixedModels: true }),
  };
  const spans = [parent];
  for (const [index, response] of responses.entries()) {
    const model = response.model ? priceModel(providers, turn.driver, response.model) : turn.model;
    if (turn.model && !model) return [turn];
    const end = Math.max(turn.start, Math.min(turn.end, response.endedAt));
    const start = Math.min(end, Math.max(turn.start, response.startedAt ?? end));
    const span: TraceSpan = {
      revision: turn.revision,
      driver: turn.driver,
      runHash: turn.runHash,
      conversationId: turn.conversationId,
      spanId: hashTelemetryId(turn.spanId + ":chat:" + index).slice(0, 16),
      parentSpanId: turn.spanId,
      name: "chat",
      ...(costs[index] && { cost: costs[index] }),
      status: response.failed ? "failed" : "completed",
      start,
      end,
      timing: response.startedAt === undefined ? "completion" : "stream",
      usageStatus: "complete",
      ...(model && { model }),
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      ...(response.cachedInputTokens !== undefined && { cachedTokens: response.cachedInputTokens }),
      ...(response.cacheCreationTokens !== undefined && {
        cacheCreationTokens: response.cacheCreationTokens,
      }),
      ...(response.reasoningTokens !== undefined && { reasoningTokens: response.reasoningTokens }),
    };
    if (!validSpan(span)) return [turn];
    spans.push(span);
  }
  return spans;
}
const validSpan = Schema.is(TraceSpan);
export const layer = Layer.effect(
  AgentTraceContext,
  Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    const token = env.PLANA_PROJECT_FILES_TOKEN;
    const endpoint = URL.parse(tracePath, env.PLANA_PROJECT_FILES_URL);
    if (!token || endpoint?.protocol !== "https:" || !tracingAllowed(env, undefined))
      return { request: () => undefined };
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const engine = yield* Orchestrator.OrchestratorV2;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const usage = yield* UsageService;
    const observers = yield* ResponseObservers;
    type TracedRun = {
      responses?: ModelResponses;
      driver: TraceDriver;
      revision: string;
      conversationId: string;
      turn?: string;
      userText?: string;
      assistantText?: string;
      exported?: boolean;
      capture: boolean;
      tools: Map<string, TraceSpan["tool"]>;
    };
    const runs = new Map<string, TracedRun>();
    const seen = new Set<string>();
    const revisionFor = (driver: TraceDriver) => agentTraceRevisionFor(policy.document, driver);
    const allowed = (run: Pick<TraceSpan, "driver" | "revision">) =>
      allowsTraceRevision(revisionFor(run.driver), run.revision);
    const context = yield* Effect.context<never>();
    // A partial batch is accepted (202) so the exporter keeps draining, but only
    // a full acknowledgement (204) makes individual runs eligible for feedback.
    const accepted = new WeakSet<HttpBody.HttpBody>();
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.timeout("5 seconds"),
      HttpClient.transform((send, request) =>
        request.body._tag === "Empty" || !tracingAllowed(env, undefined)
          ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })))
          : send.pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.tap((response) =>
                Effect.sync(() => {
                  if (response.status === 204) accepted.add(request.body);
                }),
              ),
            ),
      ),
    );
    const roots = new WeakMap<TraceSpan, TracedRun>();
    const exporter = yield* OtlpExporter.make({
      url: endpoint.href,
      headers: { authorization: "Bearer " + token, "x-t3-server-version": packageJson.version },
      label: "plana-agent",
      exportInterval: "1 second",
      maxBatchSize: traceBatchSize,
      maxQueueSize: 256,
      concurrency: 1,
      shutdownTimeout: "3 seconds",
      onDrop: (count) => dropped.updateUnsafe(count, context),
      body: (batch: TraceSpan[]) => {
        const current = batch.filter(allowed).map((span) => {
          if (
            (!span.userText && !span.assistantText) ||
            policy.document?.agentTraceMessages === "redacted"
          )
            return span;
          const { userText: _user, assistantText: _assistant, ...metadata } = span;
          return metadata;
        });
        const body = current.length ? HttpBody.jsonUnsafe(current) : HttpBody.empty;
        return [
          body,
          Effect.sync(() => {
            if (!accepted.has(body)) return;
            for (const span of current) {
              const run = roots.get(span);
              if (run) run.exported = true;
            }
          }),
        ];
      },
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    let requestSequence = 0;
    const request = (runId: string, method: string | undefined, start: number) => {
      const run = runs.get(runId);
      if (!run || !allowed(run) || !tracingAllowed(env, undefined)) return;
      const { traceId, spanId, runHash } = traceFor(run.revision, runId);
      const name = "executor." + method;
      const tool = isTraceTool(name) ? name : undefined;
      // Concurrent calls of the same kind cannot be matched by name alone.
      const matches = tool ? [...run.tools].filter(([, label]) => label === tool) : [];
      const parentSpanId =
        matches.length === 1
          ? spanId("tool.executor", matches[0]![0])
          : run.turn
            ? spanId("agent.turn", run.turn)
            : spanId("t3.run", runId);
      const id = spanId("executor.request", String(++requestSequence));
      return {
        traceparent: "00-" + traceId + "-" + id + "-01",
        finish: (end: number, status: number | undefined) => {
          if (!allowed(run) || !tracingAllowed(env, undefined)) return;
          exporter.push({
            revision: run.revision,
            driver: run.driver,
            conversationId: run.conversationId,
            runHash,
            name: "executor.request",
            spanId: id,
            parentSpanId,
            start,
            end: Math.max(start, end),
            ...(tool && { tool }),
            status: status !== undefined && status < 300 ? "completed" : "failed",
            ...(status === undefined
              ? { failure: "transport_error" as const }
              : { httpStatus: status }),
          });
        },
      };
    };
    // Either the provider or the event reader can arrive first. Both must keep the original policy and response buffer.
    const track = (id: string, threadId: string, driver: TraceDriver) => {
      const current = runs.get(id);
      if (current) return current.driver === driver && allowed(current) ? current : undefined;
      const revision = revisionFor(driver);
      if (!revision) return;
      if (runs.size >= 512) {
        const oldest = runs.keys().next();
        if (!oldest.done) runs.delete(oldest.value);
      }
      const run: TracedRun = {
        driver,
        revision,
        conversationId: hashTelemetryId(threadId),
        tools: new Map(),
        capture: policy.document?.agentTraceMessages === "redacted",
        responses: new ModelResponses(),
      };
      runs.set(id, run);
      return run;
    };
    if (observers) {
      observers.forTurn = ({ runId, threadId }, driver) =>
        track(runId, threadId, traceDriver(driver))?.responses?.observe;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          delete observers.forTurn;
        }),
      );
    }
    const canCapture = (run: TracedRun) =>
      run.capture && policy.document?.agentTraceMessages === "redacted" && allowed(run);
    const captureMessage = (run: TracedRun, message: OrchestrationV2ConversationMessage) => {
      if (!canCapture(run)) return;
      if (
        !message.streaming &&
        message.text &&
        !message.workflowScript &&
        !message.notification &&
        !message.delegatedCompletion &&
        !message.senderThreadId &&
        message.role !== "system" &&
        (message.role === "assistant" || message.createdBy === "user") &&
        hashTelemetryId(message.threadId) === run.conversationId
      ) {
        const excerpt = scrubFeedbackText(message.text, [token, env.HOME ?? ""], 256).text;
        if (message.role === "user") run.userText = excerpt;
        else run.assistantText = excerpt;
      }
    };
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (
          event.type === "run.created" ||
          (event.type === "run.updated" && event.payload.status === "starting")
        ) {
          const run = event.payload;
          if (
            run.status === "queued" ||
            !policy.document?.agentTraceRevision ||
            policy.document.limits?.telemetry === false
          )
            return Effect.void;
          return Effect.gen(function* () {
            let tracked = runs.get(run.id);
            if (!tracked) {
              const kind = (yield* registry.getProviders).find(
                (p) => p.instanceId === run.providerInstanceId,
              )?.driver;
              if (!kind) return;
              tracked = track(run.id, event.threadId, traceDriver(kind));
            }
            if (tracked?.driver === "claudeAgent") yield* usage.prepareRates;
            // Queue delivery can change providers and does not replay message.updated.
            if (event.type === "run.updated" && tracked && canCapture(tracked)) {
              const messages = yield* engine
                .getMessagesById(event.threadId, [run.userMessageId])
                .pipe(Effect.orElseSucceed(() => undefined));
              const message = messages?.get(run.userMessageId);
              if (message?.runId === run.id && message.role === "user")
                captureMessage(tracked, message);
            }
          });
        }
        if (!runs.size) return Effect.void;
        const runId = traceRunId(event);
        if (!runId) return Effect.void;
        const run = runs.get(runId);
        if (!run || !allowed(run) || (event.driver && traceDriver(event.driver) !== run.driver))
          return Effect.void;
        if (event.type === "message.updated") {
          captureMessage(run, event.payload);
          return Effect.void;
        }
        if (
          event.type === "provider-turn.updated" &&
          event.payload.runAttemptId &&
          !event.payload.completedAt
        )
          run.turn = event.payload.id;
        if (event.type === "turn-item.updated" && tool(event.payload) === "tool.executor") {
          const item = event.payload;
          if (item.completedAt) run.tools.delete(item.id);
          else if (run.tools.size < 64) run.tools.set(item.id, toolDetails(item).tool);
        }
        if (!isTraceEvent(event) || !event.payload.completedAt) return Effect.void;
        return Effect.gen(function* () {
          const providers =
            event.type === "provider-turn.updated" ? yield* registry.getProviders : [];
          if (event.type === "run.updated") {
            delete run.responses;
            delete run.userText;
            delete run.assistantText;
            run.capture = false;
          }
          const span = spanFor(event, run.driver, run.revision, providers);
          if (!span || seen.has(span.spanId)) return;
          if (seen.size >= 4096) {
            const oldest = seen.values().next();
            if (!oldest.done) seen.delete(oldest.value);
          }
          seen.add(span.spanId);
          if (event.type === "provider-turn.updated") {
            const spans = responseSpans(
              span,
              run.responses?.take(event.payload.id) ?? [],
              providers,
              yield* usage.cachedRates,
            );
            if (
              event.payload.runAttemptId &&
              run.capture &&
              policy.document?.agentTraceMessages === "redacted"
            ) {
              const first = spans.length > 1 ? 1 : 0;
              if (run.userText) spans[first] = { ...spans[first]!, userText: run.userText };
              if (run.assistantText)
                spans[spans.length - 1] = {
                  ...spans[spans.length - 1]!,
                  assistantText: run.assistantText,
                };
              delete run.userText;
              delete run.assistantText;
            }
            for (const part of spans) exporter.push(part);
          } else {
            if (event.type === "run.updated") roots.set(span, run);
            exporter.push(span);
          }
        });
      }),
    );
    const feedback = (threadId: string, runId: string, comment: string) => {
      const run = runs.get(runId);
      if (
        !run?.exported ||
        run.conversationId !== hashTelemetryId(threadId) ||
        !allowed(run) ||
        !tracingAllowed(env, undefined)
      )
        return;
      return {
        traceId: traceFor(run.revision, runId).traceId,
        submit: Effect.suspend(() =>
          allowed(run)
            ? Request.post(endpoint.href).pipe(
                Request.bearerToken(token),
                Request.bodyJson({ revision: run.revision, driver: run.driver, runId, comment }),
                Effect.flatMap(client.execute),
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.asVoid,
                Effect.catch(() => Effect.logWarning("Braintrust feedback unavailable")),
              )
            : Effect.void,
        ),
      };
    };
    return { request, feedback };
  }),
).pipe(
  Layer.provide([
    OtlpExporter.layerFlusher,
    OtlpExportFailures.layer("traces").pipe(
      Layer.provide([FetchHttpClient.layer, OtlpSerialization.layerJson]),
    ),
  ]),
);
