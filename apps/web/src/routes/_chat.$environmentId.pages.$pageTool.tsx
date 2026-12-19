import { createFileRoute } from "@tanstack/react-router";
import * as Predicate from "effect/Predicate";

type PageSearch = {
  readonly row?: string;
  /** Arguments for a page opened without a row, such as a Plana property page. */
  readonly args?: Readonly<Record<string, unknown>>;
};

// The root route owns McpAppPageHost so pooled iframes survive switching to chats or settings.
export const Route = createFileRoute("/_chat/$environmentId/pages/$pageTool")({
  validateSearch: (search: Record<string, unknown>): PageSearch => ({
    ...(typeof search.row === "string" && search.row !== "" ? { row: search.row } : {}),
    ...(Predicate.isObject(search.args) && !Array.isArray(search.args)
      ? { args: search.args as Readonly<Record<string, unknown>> }
      : {}),
  }),
});
