import {
  agentTraceRevisionFor,
  allowsTraceRevision,
  type ServerProvider,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  TraceDriver,
  TraceModel,
  tracePath,
  traceBatchSize,
  type TraceSpan,
} from "@t3tools/contracts/sandbox";
import { agentTraceId, hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";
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
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { allowedFor as tracingAllowed } from "../cloud/relayTracing.ts";
import { antigravityRateModel } from "../provider/Drivers/antigravityUsageReader.ts";
import * as OtlpExportFailures from "../observability/OtlpExportFailures.ts";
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

function tool(item: OrchestrationV2TurnItem): TraceSpan["name"] | undefined {
  switch (item.type) {
    case "dynamic_tool":
      if (item.toolSource?.key === "mcp:executor" || item.toolName?.startsWith("mcp__executor__"))
        return "tool.executor";
      return item.toolSource?.key.startsWith("mcp:") || item.toolName?.startsWith("mcp__")
        ? "tool.mcp"
        : "tool.other";
    case "command_execution":
      return "tool.command";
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
  if (!isTraceEvent(event) || !event.payload.completedAt) return;
  return event.type === "run.updated"
    ? event.payload.id
    : event.type === "provider-turn.updated"
      ? event.runId
      : event.payload.runId;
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
    ...(event.type === "provider-turn.updated" ? turnUsage(event.payload, driver, providers) : {}),
  };
}

export class AgentTraceContext extends Context.Reference<{
  readonly parent: (runId: string) => string | undefined;
}>("t3/telemetry/AgentTraceContext", { defaultValue: () => ({ parent: () => undefined }) }) {}

export const layer = Layer.effect(
  AgentTraceContext,
  Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    const token = env.PLANA_PROJECT_FILES_TOKEN;
    const endpoint = URL.parse(tracePath, env.PLANA_PROJECT_FILES_URL);
    if (!token || endpoint?.protocol !== "https:" || !tracingAllowed(env, undefined))
      return { parent: () => undefined };
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const engine = yield* Orchestrator.OrchestratorV2;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const runs = new Map<string, { driver: TraceDriver; revision: string }>();
    const seen = new Set<string>();
    const revisionFor = (driver: TraceDriver) => agentTraceRevisionFor(policy.document, driver);
    const allowed = (run: Pick<TraceSpan, "driver" | "revision">) =>
      allowsTraceRevision(revisionFor(run.driver), run.revision);
    const context = yield* Effect.context<never>();
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.timeout("5 seconds"),
      HttpClient.transform((send, request) =>
        request.body._tag === "Empty" || !tracingAllowed(env, undefined)
          ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })))
          : Effect.provideService(send, FetchHttpClient.RequestInit, { redirect: "error" }),
      ),
    );
    const exporter = yield* OtlpExporter.make({
      url: endpoint.href,
      headers: { authorization: "Bearer " + token },
      label: "plana-agent",
      exportInterval: "1 second",
      maxBatchSize: traceBatchSize,
      maxQueueSize: 256,
      concurrency: 1,
      shutdownTimeout: "3 seconds",
      onDrop: (count) => dropped.updateUnsafe(count, context),
      body: (batch: TraceSpan[]) => {
        const current = batch.filter(allowed);
        return [current.length ? HttpBody.jsonUnsafe(current) : HttpBody.empty, Effect.void];
      },
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    const parent = (runId: string) => {
      const run = runs.get(runId);
      if (!run || !allowed(run) || !tracingAllowed(env, undefined)) return;
      const { traceId, spanId } = traceFor(run.revision, runId);
      return "00-" + traceId + "-" + spanId("t3.run", runId) + "-01";
    };
    // Capture the policy once. A policy reload must never move a running chat to another organization.
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (
          event.type === "run.created" ||
          (event.type === "run.updated" && event.payload.status === "starting")
        ) {
          const run = event.payload;
          const document = policy.document;
          if (
            run.status === "queued" ||
            !document?.agentTraceRevision ||
            document.limits?.telemetry === false ||
            runs.has(run.id)
          )
            return Effect.void;
          return Effect.gen(function* () {
            const kind = (yield* registry.getProviders).find(
              (p) => p.instanceId === run.providerInstanceId,
            )?.driver;
            if (!kind) return;
            const driver = traceDriver(kind);
            const revision = revisionFor(driver);
            if (!revision) return;
            if (runs.size >= 512) {
              const oldest = runs.keys().next();
              if (!oldest.done) runs.delete(oldest.value);
            }
            runs.set(run.id, { driver, revision });
          });
        }
        if (!runs.size) return Effect.void;
        const runId = traceRunId(event);
        const run = runId && runs.get(runId);
        if (!run || !allowed(run) || (event.driver && traceDriver(event.driver) !== run.driver))
          return Effect.void;
        return Effect.gen(function* () {
          const providers =
            event.type === "provider-turn.updated" ? yield* registry.getProviders : [];
          const span = spanFor(event, run.driver, run.revision, providers);
          if (!span || seen.has(span.spanId)) return;
          if (seen.size >= 4096) {
            const oldest = seen.values().next();
            if (!oldest.done) seen.delete(oldest.value);
          }
          seen.add(span.spanId);
          exporter.push(span);
        });
      }),
    );
    return { parent };
  }),
).pipe(
  Layer.provide([
    OtlpExporter.layerFlusher,
    OtlpExportFailures.layer("traces").pipe(
      Layer.provide([FetchHttpClient.layer, OtlpSerialization.layerJson]),
    ),
  ]),
);
