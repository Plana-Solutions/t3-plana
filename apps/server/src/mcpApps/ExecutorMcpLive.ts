/**
 * The server's `ExecutorMcp`: the Executor issue tracker rides the connection `McpAppPages`
 * keeps to the server whose apps show in the sidebar, so it needs no sign-in of its own.
 *
 * @module mcpApps/ExecutorMcpLive
 */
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
  switch (error.reason) {
    case "pages-off":
      return new ExecutorMcpError({ reason: "off", detail: NO_SERVER });
    case "unauthorized":
      return new ExecutorMcpError({
        reason: "unauthorized",
        detail: "Executor refused T3's sign-in. Sign in to the server again in Settings → Tools.",
        cause: error,
      });
    case "tool-not-callable":
      return new ExecutorMcpError({
        reason: "failed",
        detail: `The connected server has no ${tool} tool, so it is not an Executor.`,
      });
    default:
      return new ExecutorMcpError({
        reason: "failed",
        detail: "Executor could not be reached. Check its server in Settings → Tools.",
        cause: error,
      });
  }
};

/** What a refused call said, when it said it as text. */
const refusalText = (content: ReadonlyArray<unknown>) =>
  content.flatMap((block) =>
    Predicate.isObject(block) && typeof block["text"] === "string" ? [block["text"]] : [],
  )[0];

const make = Effect.gen(function* () {
  const pages = yield* McpAppPages.McpAppPages;
  return ExecutorMcp.of({
    server: pages.activeServer.pipe(
      Effect.flatMap((server) => {
        const origin = server === undefined ? undefined : originOf(server.url);
        return server === undefined || origin === undefined
          ? Effect.fail(new ExecutorMcpError({ reason: "off", detail: NO_SERVER }))
          : Effect.succeed({
              origin,
              fingerprint: server.fingerprint,
              hiddenApps: server.hidden,
            });
      }),
    ),
    callTool: Effect.fn("ExecutorMcp.callTool")(function* (name, args) {
      const result = yield* pages.callServerTool(name, args).pipe(Effect.mapError(toError(name)));
      if (result.isError === true) {
        return yield* new ExecutorMcpError({
          reason: "failed",
          detail: refusalText(result.content) ?? `Executor refused ${name}.`,
        });
      }
      return result.structuredContent;
    }),
  });
});

export const layer = Layer.effect(ExecutorMcp, make);
