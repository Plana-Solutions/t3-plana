import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  ScheduledTaskService,
  WEBHOOK_ROUTE_PREFIX,
} from "../scheduledTasks/ScheduledTaskService.ts";

const decodeBinding = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      serverUrl: Schema.NonEmptyString,
      app: Schema.NonEmptyString,
      event: Schema.NonEmptyString,
      hookId: Schema.NonEmptyString,
      token: Schema.NonEmptyString,
    }),
  ),
);

const decodeEvent = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.Literal("executor.app_event"),
    data: Schema.Struct({
      app: Schema.NonEmptyString,
      event: Schema.NonEmptyString,
      data: Schema.Unknown,
    }),
  }),
);

export const appEventTask = Effect.gen(function* () {
  const config = yield* Config.option(Config.Redacted("T3CODE_MCP_APP_EVENT_TASK"));
  if (Option.isNone(config)) return undefined;
  const binding = decodeBinding(Redacted.value(config.value));
  if (Option.isNone(binding)) {
    yield* Effect.logWarning("Ignoring invalid T3CODE_MCP_APP_EVENT_TASK");
    return undefined;
  }
  const { serverUrl, app, event, hookId, token } = binding.value;
  const tasks = yield* ScheduledTaskService;
  const path = `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(hookId)}`;
  return {
    serverUrl,
    deliver: Effect.fn("McpAppEvents.deliverTask")(function* (payload: unknown, bodyText: string) {
      const parsed = decodeEvent(payload);
      if (Option.isNone(parsed)) {
        yield* Effect.logWarning("Ignoring unexpected Executor webhook format");
        return true;
      }
      const { data } = parsed.value;
      if (data.app !== app || data.event !== event) return true;
      const result = yield* tasks
        .triggerWebhook({
          hookId,
          token,
          path,
          method: "POST",
          query: "",
          headers: { "content-type": "application/json" },
          bodyText,
          body: new TextEncoder().encode(bodyText),
        })
        .pipe(Effect.result);
      if (result._tag === "Failure") return false;
      switch (result.success._tag) {
        case "accepted":
        case "disabled":
        case "expired":
        case "blocked_by_policy":
          return true;
        case "not_found":
        case "rejected_signature":
          yield* Effect.logWarning("App event task requires configuration", result.success._tag);
          return true;
        default:
          return false;
      }
    }),
  };
}).pipe(Effect.orDie);
