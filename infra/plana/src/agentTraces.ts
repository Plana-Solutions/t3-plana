import * as Braintrust from "@alchemy.run/braintrust";
import * as Retry from "@distilled.cloud/braintrust/Retry";
import * as Output from "alchemy/Output";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Layer from "effect/Layer";
import { agentTraceRevisionFor, allowsTraceRevision } from "@t3tools/contracts";
import { agentTraceId, hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Schema from "effect/Schema";
import { TraceFeedback, TraceBatch, type TraceSpan } from "@t3tools/contracts/sandbox";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import * as OtlpResource from "effect/observability/OtlpResource";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import type { TraceData } from "effect/observability/OtlpTracer";

import {
  apiBaseUrl,
  refreshProject,
  applyBraintrustPolicy,
  type PromptVersions,
  type Project,
} from "./braintrust.ts";
import { verifyProjectFilesToken } from "./projectFiles.ts";
import * as PolicyControlPlane from "./service.ts";

function traceData(
  project: Project,
  organizationId: string,
  prompts: ReadonlyMap<string, PromptVersions>,
  batch: readonly TraceSpan[],
  version: string | undefined,
): TraceData {
  return {
    resourceSpans: [
      {
        resource: OtlpResource.make({
          serviceName: "plana-t3",
          attributes: { "deployment.environment.name": project.stage },
        }),
        scopeSpans: [
          {
            scope: { name: "plana.agent" },
            spans: batch.map((span) => {
              const versions =
                span.driver === "claudeAgent" || span.driver === "codex"
                  ? prompts.get(span.revision)?.[span.driver]
                  : undefined;
              const hasUsage =
                (span.name === "agent.turn" || span.name === "chat") &&
                (span.inputTokens !== undefined || span.outputTokens !== undefined);
              const attributes: Record<string, string | boolean | number> = {
                "braintrust.span_attributes.type": hasUsage
                  ? "llm"
                  : span.name.startsWith("tool.")
                    ? "tool"
                    : "task",
                "braintrust.metadata.organization_id": organizationId,
                "braintrust.metadata.conversation_id": hashTelemetryId(
                  organizationId + ":" + span.conversationId,
                ),
                "plana.driver": span.driver,
                ...(version && {
                  "braintrust.metadata.server_version": version,
                  "service.version": version,
                }),
                "plana.status": span.status,
              };
              if (versions) attributes["plana.prompt_versions"] = versions;
              if (span.name.startsWith("tool.")) {
                attributes["gen_ai.operation.name"] = "execute_tool";
                attributes["gen_ai.tool.name"] = span.tool ?? span.name;
              }
              if (span.tool) attributes["plana.tool"] = span.tool;
              if (span.exitCode !== undefined) attributes["process.exit.code"] = span.exitCode;
              if (span.httpStatus !== undefined)
                attributes["http.response.status_code"] = span.httpStatus;
              const failure =
                span.status === "failed"
                  ? (span.failure ??
                    (span.exitCode !== undefined
                      ? "exit " + span.exitCode
                      : span.httpStatus !== undefined
                        ? "HTTP " + span.httpStatus
                        : (span.tool ?? span.name) + " failed"))
                  : undefined;
              if (failure) attributes["error.type"] = failure;
              if (span.name === "agent.turn" || span.name === "chat") {
                if (span.userText)
                  attributes["braintrust.input_json"] = JSON.stringify([
                    { role: "user", content: span.userText },
                  ]);
                if (span.assistantText)
                  attributes["braintrust.output_json"] = JSON.stringify([
                    { role: "assistant", content: span.assistantText },
                  ]);
                if (hasUsage) {
                  attributes["gen_ai.operation.name"] = "chat";
                  if (span.cost && span.usageStatus === "complete") {
                    attributes["braintrust.metrics.estimated_cost"] = span.cost.usd;
                    attributes["plana.cost_source"] = span.cost.source;
                  }
                  attributes["plana.usage_scope"] = span.name === "chat" ? "response" : "turn";
                }
                if (span.timing) attributes["plana.timing"] = span.timing;
                if (span.responseCount !== undefined)
                  attributes["plana.response_count"] = span.responseCount;
                attributes["plana.usage_status"] = span.usageStatus ?? "unavailable";
                if (span.mixedModels) attributes["plana.mixed_models"] = true;
                else if (span.model && span.usageStatus === "complete")
                  attributes["gen_ai.request.model"] = span.model;
                if (span.inputTokens !== undefined)
                  attributes["gen_ai.usage.input_tokens"] = span.inputTokens;
                if (span.outputTokens !== undefined)
                  attributes["gen_ai.usage.output_tokens"] = span.outputTokens;
                if (span.cachedTokens !== undefined)
                  attributes["gen_ai.usage.cache_read.input_tokens"] = span.cachedTokens;
                if (span.cacheCreationTokens !== undefined)
                  attributes["gen_ai.usage.cache_write.input_tokens"] = span.cacheCreationTokens;
                // Reasoning is included in output. The provider ledger can also include separately traced children.
                if (span.reasoningTokens !== undefined)
                  attributes["plana.reasoning_tokens"] = span.reasoningTokens;
                if (span.otherInputTokens !== undefined)
                  attributes["plana.other_input_tokens"] = span.otherInputTokens;
                if (span.otherOutputTokens !== undefined)
                  attributes["plana.other_output_tokens"] = span.otherOutputTokens;
              }
              return {
                name:
                  span.name === "chat" && span.model
                    ? "chat " + span.model
                    : span.name.startsWith("tool.") && span.tool
                      ? span.tool
                      : span.name,
                traceId: agentTraceId(span.revision, span.runHash),
                spanId: span.spanId,
                parentSpanId: span.parentSpanId,
                startTimeUnixNano: span.start + "000000",
                endTimeUnixNano: span.end + "000000",
                attributes: OtlpResource.entriesToAttributes(Object.entries(attributes)),
                kind: span.name === "t3.run" ? 2 : 3,
                status: {
                  ...(failure && { message: failure }),
                  code: span.status === "failed" ? 2 : span.status === "completed" ? 1 : 0,
                },
                events: [],
                links: [],
                droppedAttributesCount: 0,
                droppedEventsCount: 0,
                droppedLinksCount: 0,
              };
            }),
          },
        ],
      },
    ],
  };
}

// The project already exists. Neither scoped credential can read project settings.
export const bindLogs = Effect.fn("AgentTraces.bindLogs")(function* (project: Project) {
  const target = { id: Output.named(Output.literal(project.projectId), "PLANA_TRACE_PROJECT_ID") };
  return yield* Effect.all({
    insert: Braintrust.Logs.Insert<never>(target),
    feedback: Braintrust.Logs.Feedback<never>(target),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Braintrust.Logs.InsertHttp, Braintrust.Logs.FeedbackHttp).pipe(
        Layer.provide(Braintrust.runtimeCredentials({ apiKey: project.token, apiBaseUrl })),
      ),
    ),
  );
});

const write = <A, E>(operation: Effect.Effect<A, E, RuntimeContext>) =>
  operation.pipe(
    // Workers require manual redirects. Reject them before the SDK can replay a comment.
    Effect.updateService(FetchHttpClient.Fetch, (send) => async (input, init) => {
      const response = await send(input, { ...init, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) throw new Error("Braintrust redirect");
      return response;
    }),
    Retry.none,
    Effect.timeout("2 seconds"),
  );

const denied = Response.empty({ status: 403 });
export const ingest = Effect.fn("AgentTraces.ingest")(
  function* (
    request: HttpServerRequest.HttpServerRequest,
    key: Redacted.Redacted<string>,
    project: Project,
    logs: Effect.Success<ReturnType<typeof bindLogs>>,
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
    if ("comment" in batch) {
      const traceId = agentTraceId(batch.revision, hashTelemetryId(batch.runId));
      const id = hashTelemetryId(traceId + ":t3.run:" + batch.runId).slice(0, 16);
      yield* write(
        logs.feedback({
          feedback: [{ id, comment: batch.comment, source: "external" }],
        }),
      );
      return Response.empty({ status: 204 });
    }
    const version = request.headers["x-t3-server-version"]?.match(
      /^\d+\.\d+\.\d+-plana(?:\.\d{1,16})?$/,
    )?.[0];
    const encoder = yield* OtlpSerialization.OtlpSerialization;
    const result = yield* Request.post(apiBaseUrl + "/otel/v1/traces").pipe(
      Request.bearerToken(Redacted.value(project.token)),
      Request.setHeader("x-bt-parent", "project_id:" + project.projectId),
      Request.setBody(
        encoder.traces(traceData(project, policyView.organizationId, versions, batch, version)),
      ),
      HttpClient.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout("4 seconds"),
    );
    if (result.status < 200 || result.status >= 300) return Response.empty({ status: 502 });
    // A full OTLP protobuf acknowledgement is empty. A partial response cannot tell
    // us which root spans were rejected, so do not mark the batch as linkable.
    if (result.status !== 204) {
      const body = yield* result.arrayBuffer.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kilobytes(16)),
        Effect.timeout("2 seconds"),
      );
      if (body.byteLength && new TextDecoder().decode(body).trim() !== "{}")
        return Response.empty({ status: 202 });
    }
    const events = batch.flatMap((span) => {
      if (
        !["chat", "agent.turn", "t3.run"].includes(span.name) ||
        (span.driver !== "codex" && span.driver !== "claudeAgent")
      )
        return [];
      const label = versions.get(span.revision)?.[span.driver];
      if (!label || label.includes(",")) return [];
      const [id, version] = label.split(/[+@]/);
      if (!id || !version) return [];
      return [
        {
          id: span.spanId,
          _is_merge: true,
          origin: { object_type: "prompt", object_id: project.projectId, id, _xact_id: version },
        },
      ];
    });
    if (events.length)
      yield* write(logs.insert({ events })).pipe(
        Effect.catch(() => Effect.logWarning("Braintrust prompt origin unavailable")),
      );
    return Response.empty({ status: 204 });
  },
  Effect.provide([FetchHttpClient.layer, OtlpSerialization.layerProtobuf]),
  Effect.catchCause(() => Effect.succeed(Response.empty({ status: 503 }))),
);
