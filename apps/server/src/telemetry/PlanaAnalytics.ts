import type {
  McpAppCallToolInput,
  McpAppCallToolResult,
  McpAppOpenPageInput,
  McpAppPageOpened,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type { AnalyticsService } from "./AnalyticsService.ts";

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
  return event === undefined ? Effect.succeed(false) : analytics.record(`plana.${event}`);
}

// Catalog refreshes can race, and the first one can precede a valid relay policy.
export const makeWorkspaceReady = Effect.fn("PlanaAnalytics.makeWorkspaceReady")(function* (
  analytics: AnalyticsService["Service"],
) {
  const recorded = yield* SynchronizedRef.make(false);
  return SynchronizedRef.updateEffect(recorded, (done) =>
    done ? Effect.succeed(true) : recordInteraction(analytics, "workspace_ready"),
  );
});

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

export type PlanaEvent =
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
