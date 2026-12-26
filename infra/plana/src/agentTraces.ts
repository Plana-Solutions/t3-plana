import { fromApiKey } from "@distilled.cloud/braintrust/Credentials";
import * as Logs from "@distilled.cloud/braintrust/logs";
import { agentTraceRevisionFor, allowsTraceRevision } from "@t3tools/contracts";
import { agentTraceId, hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Schema from "effect/Schema";
import { TraceFeedback, TraceBatch, type TraceSpan } from "@t3tools/contracts/sandbox";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";

import {
  apiBaseUrl,
  refreshProject,
  applyBraintrustPolicy,
  type PromptVersions,
  type Project,
} from "./braintrust.ts";
import { verifyProjectFilesToken } from "./projectFiles.ts";
import * as PolicyControlPlane from "./service.ts";

// A sandbox supplies span IDs. Scope the writable row key to the organization's
// trace while keeping W3C IDs intact for Executor spans joined via traceparent.
const rowId = (traceId: string, spanId: string) => traceId + ":" + spanId;

function logEvent(
  project: Project,
  organizationId: string,
  prompts: ReadonlyMap<string, PromptVersions>,
  span: TraceSpan,
  serverVersion: string | undefined,
): Logs.InsertProjectLogsEvent {
  const traceId = agentTraceId(span.revision, span.runHash);
  const versions =
    span.driver === "claudeAgent" || span.driver === "codex"
      ? prompts.get(span.revision)?.[span.driver]
      : undefined;
  const chat = span.name === "chat" || span.name === "agent.turn";
  const llm =
    chat &&
    (span.name === "chat" || span.inputTokens !== undefined || span.outputTokens !== undefined);
  const tool = span.name.startsWith("tool.");
  const cost = llm && span.usageStatus === "complete" ? span.cost : undefined;
  const origin =
    (chat || span.name === "t3.run") && versions && !versions.includes(",")
      ? versions.split(/[+@]/)
      : undefined;
  const failure =
    span.failure ??
    (span.exitCode !== undefined
      ? "exit " + span.exitCode
      : span.httpStatus !== undefined
        ? "HTTP " + span.httpStatus
        : (span.tool ?? span.name) + " failed");
  return {
    id: rowId(traceId, span.spanId),
    root_span_id: traceId,
    span_id: span.spanId,
    span_parents: span.parentSpanId ? [span.parentSpanId] : [],
    created: DateTime.formatIso(DateTime.makeUnsafe(span.start)),
    span_attributes: {
      type: llm ? "llm" : tool ? "tool" : "task",
      name:
        span.name === "chat" && span.model
          ? "chat " + span.model
          : tool && span.tool
            ? span.tool
            : span.name,
    },
    ...(origin?.[0] &&
      origin[1] && {
        origin: {
          object_type: "prompt",
          object_id: project.projectId,
          id: origin[0],
          _xact_id: origin[1],
        },
      }),
    ...(span.status === "failed" && { error: failure }),
    ...(chat && span.userText && { input: [{ role: "user", content: span.userText }] }),
    ...(chat &&
      span.assistantText && { output: [{ role: "assistant", content: span.assistantText }] }),
    metadata: {
      organization_id: organizationId,
      conversation_id: hashTelemetryId(organizationId + ":" + span.conversationId),
      service: "plana-t3",
      environment: project.stage,
      server_version: serverVersion,
      driver: span.driver,
      status: span.status,
      prompt_versions: versions,
      tool: span.tool,
      exit_code: span.exitCode,
      http_status: span.httpStatus,
      ...(chat && {
        model: !span.mixedModels && span.usageStatus === "complete" ? span.model : undefined,
        mixed_models: span.mixedModels,
        timing: span.timing,
        response_count: span.responseCount,
        usage_status: span.usageStatus ?? "unavailable",
        usage_scope: llm ? (span.name === "chat" ? "response" : "turn") : undefined,
        cost_source: cost?.source,
        other_input_tokens: span.otherInputTokens,
        other_output_tokens: span.otherOutputTokens,
      }),
    },
    metrics: {
      start: span.start / 1000,
      end: span.end / 1000,
      ...(llm && {
        prompt_tokens: span.inputTokens,
        completion_tokens: span.outputTokens,
        tokens:
          span.inputTokens !== undefined && span.outputTokens !== undefined
            ? span.inputTokens + span.outputTokens
            : undefined,
        prompt_cached_tokens: span.cachedTokens,
        prompt_cache_creation_tokens: span.cacheCreationTokens,
        completion_reasoning_tokens: span.reasoningTokens,
        estimated_cost: cost?.usd,
      }),
    },
  };
}

const denied = Response.empty({ status: 403 });
export const ingest = Effect.fn("AgentTraces.ingest")(
  function* (
    request: HttpServerRequest.HttpServerRequest,
    key: Redacted.Redacted<string>,
    project: Project,
    role: (owner: { orgId: string; userId: string }) => Effect.Effect<string | null>,
    history: (
      orgId: string,
      revisions: readonly string[],
    ) => Effect.Effect<readonly (PromptVersions & { revision: string })[]>,
  ) {
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token || request.method !== "POST") return denied;
    const owner = yield* verifyProjectFilesToken(key, token);
    if (!owner || !(yield* role(owner))) return denied;
    const batch = yield* HttpIncomingMessage.schemaBodyJson(
      Schema.Union([TraceBatch, TraceFeedback]),
      {
        onExcessProperty: "error",
      },
    )(request).pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kilobytes(256)),
      Effect.orElseSucceed(() => undefined),
    );
    if (!batch) return Response.empty({ status: 400 });
    const policy = yield* PolicyControlPlane.PolicyControlPlane;
    const { document } = yield* policy.getOrgPolicy(owner.orgId);
    if (document.limits?.telemetry === false) return denied;
    const policyView = applyBraintrustPolicy(
      document,
      yield* refreshProject(project, owner.orgId),
      owner.orgId,
    );
    const versions = new Map<string, PromptVersions>();
    const missing = new Set<string>();
    for (const span of "comment" in batch ? [batch] : batch) {
      const current = agentTraceRevisionFor(policyView.document, span.driver);
      if (!current || ("end" in span && span.end < span.start)) return denied;
      if (
        "name" in span &&
        (span.userText !== undefined || span.assistantText !== undefined) &&
        (document.agentTraceMessages !== "redacted" ||
          (span.name !== "agent.turn" && span.name !== "chat"))
      )
        return denied;
      // Also accept the current pre-upgrade digest while sandboxes refresh policy.
      if (span.revision === current || span.revision === policyView.digest)
        versions.set(span.revision, policyView.versions);
      else if (project.reader && allowsTraceRevision(current, span.revision))
        missing.add(span.revision);
      else return denied;
    }
    if (missing.size) {
      for (const row of yield* history(owner.orgId, [...missing])) versions.set(row.revision, row);
      for (const revision of missing) if (!versions.has(revision)) return denied;
    }
    const credentials = fromApiKey({ apiKey: project.token, apiBaseUrl });
    if ("comment" in batch) {
      const traceId = agentTraceId(batch.revision, hashTelemetryId(batch.runId));
      const spanId = hashTelemetryId(traceId + ":t3.run:" + batch.runId).slice(0, 16);
      yield* Logs.createProjectLogFeedback({
        project_id: project.projectId,
        feedback: [{ id: rowId(traceId, spanId), comment: batch.comment, source: "external" }],
      }).pipe(Effect.provide(credentials), Effect.timeout("2 seconds"));
      return Response.empty({ status: 204 });
    }
    const version = request.headers["x-t3-server-version"]?.match(
      /^\d+\.\d+\.\d+-plana(?:\.\d{1,16})?$/,
    )?.[0];
    const events = batch.map((span) =>
      logEvent(project, policyView.organizationId, versions, span, version),
    );
    const { row_ids } = yield* Logs.insertProjectLogEvents({
      project_id: project.projectId,
      events,
    }).pipe(Effect.provide(credentials), Effect.timeout("4 seconds"));
    // Only link a run once Braintrust has acknowledged every submitted row.
    const accepted = new Set(row_ids);
    return Response.empty({
      status: events.every((event) => event.id && accepted.has(event.id)) ? 204 : 202,
    });
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause(() => Effect.succeed(Response.empty({ status: 503 }))),
);
