import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";

export function sidebarCatalog(
  environmentId: EnvironmentId,
  pages: Extract<McpAppPagesState, { readonly _tag: "ready" }>,
  hidden: readonly string[],
) {
  return {
    environmentId,
    server: pages.server,
    apps: pages.apps,
    hidden,
    shown: pages.apps.filter((app) => !hidden.includes(app.id)),
    rowApps: pages.rowApps?.filter((id) => !hidden.includes(id)),
  };
}

export interface McpAppPageLink {
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly args?: Readonly<Record<string, string>>;
}

const ROW_FRAGMENT = "#row=";

export function rowRequest(
  state: McpAppPagesState | null,
  ids: readonly string[],
  rowId: string | null,
) {
  if (state?._tag !== "ready" || !rowId) return undefined;
  const lookup = (id: string) => state.apps.some((app) => app.id === id && app.lookupOnly);
  const rowApps = ids.filter((id) => state.rowApps?.includes(id) || lookup(id));
  if (!rowApps.length) return undefined;
  // A collection returns all its rows. Only an ID lookup needs a separate query per record.
  return rowApps.some(lookup) ? { rowApps, rowId } : { rowApps };
}

/**
 * The page a `ui://` link opens: one advertising the link, or the link as Executor wraps an app's
 * own URI (`ui://<slug>/<encoded uri>`). Among pages sharing it, the current page wins, then a
 * sidebar page; `#row=<id>` picks a row of one of them. Hidden or unknown targets resolve to nothing.
 */
export function resolveMcpAppPageLink(
  state: McpAppPagesState | null,
  link: string,
  currentPageTool: string,
  hidden: ReadonlyArray<string>,
): McpAppPageLink | ReturnType<typeof rowRequest> {
  if (state?._tag !== "ready") return undefined;
  const fragment = link.indexOf("#");
  const url = fragment === -1 ? link : link.slice(0, fragment);
  let rowId: string | null = null;
  const hash = fragment === -1 ? "" : link.slice(fragment);
  const pageParams = hash.startsWith("#page=") ? new URLSearchParams(hash.slice(1)) : null;
  if (hash.startsWith(ROW_FRAGMENT)) {
    try {
      rowId = decodeURIComponent(link.slice(fragment + ROW_FRAGMENT.length));
    } catch {
      return undefined;
    }
  } else if (fragment !== -1 && !pageParams) return undefined;
  const apps = state.apps.filter((app) => !hidden.includes(app.id));
  const current = apps.find((app) => app.pages.some((page) => page.pageTool === currentPageTool));
  const ordered =
    current === undefined ? apps : [current, ...apps.filter((app) => app !== current)];
  const deferred: string[] = [];
  for (const app of ordered) {
    const wrapped = `ui://${app.id}/${encodeURIComponent(url)}`;
    const matches = app.pages.filter(
      (page) => page.resourceUri === url || page.resourceUri === wrapped,
    );
    if (pageParams) {
      if (app !== current) continue;
      const pageTool = `${app.id}.${pageParams.get("page")}`;
      if (!matches.some((page) => page.pageTool === pageTool)) return undefined;
      pageParams.delete("page");
      return { pageTool, rowId: null, args: Object.fromEntries(pageParams) };
    }
    if (rowId !== null) {
      const row = app.rows.find(
        (candidate) =>
          candidate.id === rowId && matches.some((page) => page.pageTool === candidate.pageTool),
      );
      if (row !== undefined) return { pageTool: row.pageTool, rowId };
      if (matches.length) deferred.push(app.id);
      continue;
    }
    const chosen =
      matches.find((page) => page.pageTool === currentPageTool) ??
      matches.find((page) => page.sidebar) ??
      matches[0];
    if (chosen !== undefined) return { pageTool: chosen.pageTool, rowId: null };
  }
  return rowRequest(state, deferred, rowId);
}
