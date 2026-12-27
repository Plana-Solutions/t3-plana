import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { useMatch, useMatches } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import { lazy, Suspense, useState } from "react";

import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { mcpAppPages } from "./state";

const McpAppPageView = lazy(() =>
  import("./McpAppPageView").then((module) => ({ default: module.McpAppPageView })),
);

/**
 * Keeps visited MCP app iframes mounted across chat and settings navigation so returning to an
 * app page does not re-download its HTML asset or re-run `ui/initialize`.
 */
export function McpAppPageHost() {
  const active = useMatch({
    from: "/_chat/$environmentId/pages/$pageTool",
    shouldThrow: false,
    select: ({ params, search }) => ({
      environmentId: EnvironmentId.make(params.environmentId),
      pageTool: params.pageTool,
      rowId: search.row ?? null,
      args: search.args ?? null,
    }),
  });
  const modal = useMatches({
    select: (matches) => matches.some((entry) => isAppModalPage(entry.pathname)),
  });
  const hasPages = useAtomValue(mcpAppPages.framePool, (pool) => pool.length > 0);
  const [retained, setRetained] = useState(active);
  const pageTarget = active ?? (hasPages ? retained : undefined);
  if (!Equal.equals(retained, pageTarget)) setRetained(pageTarget);
  const pageVisible = active !== undefined && !modal;
  if (!pageTarget) return null;
  return (
    <Suspense fallback={pageVisible ? <SidebarInset className="h-dvh" /> : null}>
      <McpAppPageView {...pageTarget} background={!pageVisible} />
    </Suspense>
  );
}
