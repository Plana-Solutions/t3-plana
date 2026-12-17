import { useAtomValue } from "@effect/atom-react";
import { McpAppContextObject, type EnvironmentId } from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { deepEqual } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import type { TimelineEntry } from "../session-logic";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { mcpAppPages } from "./state";

const isContextObject = Schema.is(McpAppContextObject);

export function useMcpAppLinks(environmentId: EnvironmentId, entries: readonly TimelineEntry[]) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.mcpAppPages;
  const ids = new Set<string>();
  if (settings?.server) {
    for (const entry of entries) {
      if (entry.kind !== "mcp-app" || entry.mcpApp.server !== settings.server) continue;
      const id = pageAppId(entry.mcpApp.tool);
      if (!settings.hidden.includes(id)) ids.add(id);
    }
  }
  const { data, isPending } = useEnvironmentQuery(
    ids.size ? mcpAppPages.pages({ environmentId, input: { rowApps: [...ids].sort() } }) : null,
  );
  if (!ids.size) return undefined;
  return ({ mcpApp, toolInput }: Extract<TimelineEntry, { kind: "mcp-app" }>) => {
    const { server, tool, resourceUri } = mcpApp;
    const appId = pageAppId(tool);
    if (server !== settings?.server || settings.hidden.includes(appId)) return undefined;
    // Avoid mounting a full dashboard during the first catalog read.
    if (!data && isPending) return null;
    if (data?._tag !== "ready" || data.server !== server) return undefined;
    const app = data.apps.find((entry) => entry.id === appId);
    if (!app?.pages.some((p) => p.readOnly && p.pageTool === tool && p.resourceUri === resourceUri))
      return undefined;
    const match = app.rows.find(
      (row) => !row.action && row.pageTool === tool && deepEqual(row.arguments, toolInput),
    );
    if (!match || !isContextObject(match.arguments)) return undefined;
    return mcpAppResourceContextRecord(
      { environmentId, appId, pageTool: tool, arguments: match.arguments },
      match.title,
    );
  };
}
