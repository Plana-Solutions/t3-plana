import type {
  McpAppCallToolInput,
  McpAppCallToolResult,
  McpAppOpenPageInput,
  McpAppPageOpened,
  PlanaAnalyticsContext,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { AnalyticsService, BufferedAnalyticsEvent } from "./AnalyticsService.ts";

const Interaction = Schema.Literals([
  "workspace_authenticated",
  "workspace_ready",
  "case_created",
  "case_opened",
  "file_link_issued",
  "files_opened",
  "app_opened",
]);
type Interaction = typeof Interaction.Type;
const isInteraction = Schema.is(Interaction);

export function recordInteraction(
  analytics: AnalyticsService["Service"],
  event: Interaction | undefined,
) {
  return event === undefined ? Effect.void : analytics.record(`plana.${event}`).pipe(Effect.asVoid);
}

export function pageOpened(
  input: McpAppOpenPageInput,
  page: McpAppPageOpened,
): Interaction | undefined {
  if (page.toolCall.result.isError) return undefined;
  if (input.pageTool.endsWith(".show_case")) return "case_opened";
  if (input.pageTool.endsWith(".show_files")) return "files_opened";
  return "app_opened";
}

export function toolCompleted(
  input: McpAppCallToolInput,
  result: McpAppCallToolResult,
): Interaction | undefined {
  if (result.isError || !("pageTool" in input) || !("name" in input)) return undefined;
  const app = input.pageTool.split(".")[0];
  if (input.name === `${app}.cases.create`) return "case_created";
  if (input.name === `${app}.files.presign`) return "file_link_issued";
  return undefined;
}

const Request = Schema.Struct({
  requestKind: Schema.Literal("user"),
  terminalStatus: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
  durationMs: Schema.optionalKey(Schema.Finite),
  inputTokens: Schema.optionalKey(Schema.Finite),
  outputTokens: Schema.optionalKey(Schema.Finite),
});
const isRequest = Schema.is(Request);

type PlanaEvent =
  | {
      readonly event: Interaction | "chat_started" | "chat_message_sent";
      readonly properties?: never;
    }
  | {
      readonly event: "chat_reply_completed" | "chat_reply_incomplete";
      readonly properties: typeof Request.Type;
    };

// Project fields explicitly. Upstream events can carry anonymous feedback, owner IDs or future fields.
export function projectEvent(
  name: string,
  properties?: Readonly<Record<string, unknown>>,
): PlanaEvent | undefined {
  switch (name) {
    case "client.thread.started":
      return { event: "chat_started" };
    case "client.turn.requested":
      return { event: "chat_message_sent" };
    case "provider.request.completed": {
      if (!isRequest(properties)) return undefined;
      const { requestKind, terminalStatus, durationMs, inputTokens, outputTokens } = properties;
      return {
        event: terminalStatus === "completed" ? "chat_reply_completed" : "chat_reply_incomplete",
        properties: {
          requestKind,
          terminalStatus,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
        },
      };
    }
    default: {
      if (!name.startsWith("plana.")) return undefined;
      const event = name.slice("plana.".length);
      return isInteraction(event) ? { event } : undefined;
    }
  }
}

// Enforce the capture-time membership again on retries, even when two orgs share a policy ETag.
export const sendBatch = Effect.fn("PlanaAnalytics.sendBatch")(function* (
  client: HttpClient.HttpClient,
  context: PlanaAnalyticsContext,
  events: ReadonlyArray<BufferedAnalyticsEvent>,
) {
  const batch = events
    .filter(
      ({ plana }) =>
        plana?.userId === context.userId &&
        plana.organizationId === context.organizationId &&
        plana.projectToken === context.projectToken,
    )
    .map((event) => ({
      uuid: event.uuid,
      event: event.event,
      timestamp: event.capturedAt,
      distinct_id: context.userId,
      properties: {
        ...event.properties,
        organization_id: context.organizationId,
        source: "plana_t3",
        $process_person_profile: false,
        $geoip_disable: true,
      },
    }));
  if (!batch.length) return;
  yield* HttpClientRequest.post("https://eu.i.posthog.com/batch/").pipe(
    HttpClientRequest.bodyJson({ api_key: context.projectToken, batch }),
    Effect.flatMap(client.execute),
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );
});
