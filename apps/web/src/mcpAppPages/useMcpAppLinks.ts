import { useAtomValue } from "@effect/atom-react";
import { McpAppContextObject, type EnvironmentId } from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { pageAppId } from "@t3tools/shared/mcpApp";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import type { TimelineEntry } from "../session-logic";
import { serverEnvironment } from "../state/server";
import { mcpAppPages } from "./state";

const isContextObject = Schema.is(McpAppContextObject);

// Keep each app's query mounted when a new tool appears. Hiding an existing frame loses form input.
type Catalog = { environmentId: EnvironmentId; server: string; ids: string[] };
const chatPages = Atom.family(({ environmentId, server, ids }: Catalog) =>
  Atom.make((get) => {
    if (ids.length) get(mcpAppPages.pagesChangedListener(environmentId));
    return ids.map((id) => {
      const result = get(mcpAppPages.pages({ environmentId, input: { rowApps: [id] } }));
      if (AsyncResult.isInitial(result) && result.waiting) return { id, app: null };
      const data = AsyncResult.getOrElse(result, () => null);
      const apps = data?._tag === "ready" && data.server === server ? data.apps : [];
      return { id, app: apps.find((entry) => entry.id === id) };
    });
  }).pipe(
    Atom.withEquality(Equal.equals),
    Atom.map((pages) => {
      if (!pages.length) return undefined;
      return ({ mcpApp, toolInput }: Extract<TimelineEntry, { kind: "mcp-app" }>) => {
        if (mcpApp.server !== server) return undefined;
        const { tool, resourceUri } = mcpApp;
        const app = pages.find(({ id }) => id === pageAppId(tool))?.app;
        if (app === null) return null;
        if (
          !app?.pages.some(
            (p) => p.readOnly && p.pageTool === tool && p.resourceUri === resourceUri,
          )
        )
          return undefined;
        const match = app.rows.find(
          (row) => !row.action && row.pageTool === tool && Equal.equals(row.arguments, toolInput),
        );
        if (!match || !isContextObject(match.arguments)) return undefined;
        return mcpAppResourceContextRecord(
          { environmentId, appId: app.id, pageTool: tool, arguments: match.arguments },
          match.title,
        );
      };
    }),
  ),
);

export function useMcpAppLinks(environmentId: EnvironmentId, entries: readonly TimelineEntry[]) {
  const settings = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (s) => s?.mcpAppPages,
  );
  const server = settings?.server ?? "";
  const ids = new Set<string>();
  if (settings && server) {
    for (const entry of entries) {
      if (entry.kind !== "mcp-app" || entry.mcpApp.server !== server) continue;
      const id = pageAppId(entry.mcpApp.tool);
      if (!settings.hidden.includes(id)) ids.add(id);
    }
  }
  return useAtomValue(chatPages({ environmentId, server, ids: [...ids].sort() }));
}
