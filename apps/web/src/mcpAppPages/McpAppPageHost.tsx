import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { useMatches } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import { lazy, Suspense, useState } from "react";

import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { mcpAppPages } from "./state";

const McpAppPageView = lazy(() =>
  import("./McpAppPageView").then((module) => ({ default: module.McpAppPageView })),
);

interface McpAppPageRouteTarget {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly args: Readonly<Record<string, unknown>> | null;
}

/**
 * Keeps visited MCP app iframes mounted across chat and settings navigation so returning to an
 * app page does not re-download its HTML asset or re-run `ui/initialize`.
 */
export function McpAppPageHost() {
  const { activePageTarget, modalOpen } = useMatches({
    select: (matches) => {
      const modal = matches.some((entry) => isAppModalPage(entry.pathname));
      const match = matches.find(
        (entry) => entry.routeId === "/_chat/$environmentId/pages/$pageTool",
      );
      if (!match) return { activePageTarget: null, modalOpen: modal };
      const params = match.params as { readonly environmentId: string; readonly pageTool: string };
      const search = match.search as {
        readonly row?: string;
        readonly args?: Readonly<Record<string, unknown>>;
      };
      return {
        activePageTarget: {
          environmentId: EnvironmentId.make(params.environmentId),
          pageTool: params.pageTool,
          rowId: search.row ?? null,
          args: search.args ?? null,
        } satisfies McpAppPageRouteTarget,
        modalOpen: modal,
      };
    },
  });
  const hasPooledPages = useAtomValue(mcpAppPages.framePool).length > 0;
  const [retainedPageTarget, setRetainedPageTarget] = useState<McpAppPageRouteTarget | null>(
    activePageTarget,
  );
  if (activePageTarget !== null) {
    if (!Equal.equals(retainedPageTarget, activePageTarget)) {
      setRetainedPageTarget(activePageTarget);
    }
  } else if (retainedPageTarget !== null && !hasPooledPages) {
    setRetainedPageTarget(null);
  }
  const pageTarget = activePageTarget ?? (hasPooledPages ? retainedPageTarget : null);
  const pageVisible = activePageTarget !== null && !modalOpen;
  if (!pageTarget) return null;
  return (
    <Suspense fallback={pageVisible ? <SidebarInset className="h-dvh" /> : null}>
      <McpAppPageView
        environmentId={pageTarget.environmentId}
        pageTool={pageTarget.pageTool}
        rowId={pageTarget.rowId}
        args={pageTarget.args}
        background={!pageVisible}
      />
    </Suspense>
  );
}
