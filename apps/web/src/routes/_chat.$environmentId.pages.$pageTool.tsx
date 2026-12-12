import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Predicate from "effect/Predicate";

import { McpAppPageView } from "../mcpAppPages/McpAppPageView";
import { enterPlanaPage } from "../plana/projectSidebarState";
import { appAtomRegistry } from "../rpc/atomRegistry";

function McpAppPageRouteView() {
  const { environmentId, pageTool } = Route.useParams();
  const { row, args } = Route.useSearch();
  return (
    <McpAppPageView
      environmentId={EnvironmentId.make(environmentId)}
      pageTool={pageTool}
      rowId={row ?? null}
      args={args ?? null}
    />
  );
}

type PageSearch = {
  readonly row?: string;
  /** Arguments for a page opened without a row, such as a Plana property page. */
  readonly args?: Readonly<Record<string, unknown>>;
};

function enterPage({
  params,
  search,
}: {
  params: { environmentId: string; pageTool: string };
  search: PageSearch;
}) {
  enterPlanaPage(
    appAtomRegistry,
    EnvironmentId.make(params.environmentId),
    params.pageTool,
    search.args,
  );
}

export const Route = createFileRoute("/_chat/$environmentId/pages/$pageTool")({
  onEnter: enterPage,
  onStay: enterPage,
  validateSearch: (search: Record<string, unknown>): PageSearch => ({
    ...(typeof search.row === "string" && search.row !== "" ? { row: search.row } : {}),
    ...(Predicate.isObject(search.args) && !Array.isArray(search.args)
      ? { args: search.args as Readonly<Record<string, unknown>> }
      : {}),
  }),
  component: McpAppPageRouteView,
});
