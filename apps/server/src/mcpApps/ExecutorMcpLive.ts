import type { McpAppRequestError } from "@t3tools/contracts";
import { ExecutorMcp, ExecutorMcpError } from "@t3tools/issue-tracker-executor/server/ExecutorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import * as McpAppPages from "./McpAppPages.ts";

const NO_SERVER =
  "No Executor is connected. In Settings → Tools, turn on “Its apps show in the sidebar” for your Executor server.";

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

const toError = (tool: string) => (error: McpAppRequestError) => {
  if (error.reason === "pages-off")
    return new ExecutorMcpError({ reason: "off", detail: NO_SERVER });
  if (error.reason === "unauthorized") {
    return new ExecutorMcpError({
      reason: "unauthorized",
      detail: "Executor refused T3's sign-in. Sign in to the server again in Settings → Tools.",
      cause: error,
    });
  }
  return new ExecutorMcpError({
    reason: "failed",
    detail:
      error.reason === "tool-not-callable"
        ? `The connected server has no ${tool} tool, so it is not an Executor.`
        : "Executor could not be reached. Check its server in Settings → Tools.",
    ...(error.reason === "tool-not-callable" ? {} : { cause: error }),
  });
};

export const layer = Layer.effect(
  ExecutorMcp,
  Effect.map(McpAppPages.McpAppPages, (pages) =>
    ExecutorMcp.of({
      server: pages.activeServer.pipe(
        Effect.flatMap((server) => {
          const origin = server && originOf(server.url);
          return server && origin
            ? Effect.succeed({ origin, fingerprint: server.fingerprint, hiddenApps: server.hidden })
            : Effect.fail(new ExecutorMcpError({ reason: "off", detail: NO_SERVER }));
        }),
      ),
      callTool: Effect.fn("ExecutorMcp.callTool")(function* (name, args) {
        const result = yield* pages.callServerTool(name, args).pipe(Effect.mapError(toError(name)));
        if (result.isError === true) {
          const text = result.content.find(
            (b): b is { text: string } => Predicate.isObject(b) && typeof b["text"] === "string",
          )?.text;
          return yield* new ExecutorMcpError({
            reason: "failed",
            detail: text ?? `Executor refused ${name}.`,
          });
        }
        return result.structuredContent;
      }),
    }),
  ),
);
