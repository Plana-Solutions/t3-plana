import { useAtomValue } from "@effect/atom-react";
import { McpAppContextObject, type EnvironmentId } from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { assessmentPage, municipalApp } from "@t3tools/shared/planaAssessment";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  casePageArgs,
  decodeProjectCase,
  findProjectApp,
  legacyProjectLink,
} from "../plana/projectSidebar.logic";
import { casePageIdentity } from "../plana/projectSidebarState";
import { formatAppPageTitle } from "./pageLabels";
import type { TimelineEntry } from "../session-logic";
import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { mcpAppPages } from "./state";

const isContextObject = Schema.is(McpAppContextObject);

type AppEntry = Extract<TimelineEntry, { kind: "mcp-app" }>;

// These page tools return the standalone board, even when called during an assessment.
const isBoard = ({ mcpApp }: AppEntry) =>
  mcpApp.server === "executor" &&
  (mcpApp.tool === assessmentPage || mcpApp.tool === municipalApp + ".overview");

const hasResult = Schema.is(
  Schema.Struct({
    result: Schema.Struct({
      isError: Schema.optionalKey(Schema.Literal(false)),
      structuredContent: Schema.Unknown,
    }),
  }),
);

const hasLink = Schema.is(
  Schema.Struct({
    pageLink: Schema.Struct({ title: Schema.NonEmptyString, arguments: McpAppContextObject }),
  }),
);

// Keep each app's query mounted when a new tool appears. Hiding an existing frame loses form input.
type LinkEntry = Pick<
  AppEntry,
  "id" | "itemId" | "sourceThreadId" | "revision" | "toolInput" | "mcpApp"
>;
type Catalog = {
  environmentId: EnvironmentId;
  server: string;
  ids: string[];
  entries: LinkEntry[];
};
const chatPages = Atom.family(({ environmentId, server, ids, entries }: Catalog) =>
  Atom.make((get) => {
    if (ids.length) get(mcpAppPages.pagesChangedListener(environmentId));
    const pages = ids.map((id) => {
      const result = get(mcpAppPages.pages({ environmentId, input: { rowApps: [id] } }));
      if (AsyncResult.isInitial(result) && result.waiting) return { id, app: null };
      const data = AsyncResult.getOrElse(result, () => null);
      const apps = data?._tag === "ready" && data.server === server ? data.apps : [];
      return { id, app: apps.find((entry) => entry.id === id) };
    });
    return entries.map(({ id, mcpApp, toolInput, sourceThreadId, itemId, revision }) => {
      const resolve = () => {
        const { tool, resourceUri } = mcpApp;
        const app = pages.find(({ id }) => id === pageAppId(tool))?.app;
        if (app === null) return null;
        const page = app?.pages.find((p) => p.pageTool === tool && p.resourceUri === resourceUri);
        if (!app || !page?.readOnly) return undefined;
        const match = app.rows.find(
          (row) => row.pageTool === tool && Equal.equals(row.arguments, toolInput),
        );
        if (match?.action) return undefined;
        let target =
          match && isContextObject(match.arguments)
            ? { title: match.title, arguments: match.arguments }
            : undefined;
        // A municipal show_case opens an editor. Link the case instead of mounting it in chat.
        const owner =
          server === "executor" && app.projectTool === tool ? findProjectApp([app]) : null;
        if (!target && owner && !owner.showPropertyTool) {
          const project = casePageIdentity(tool, toolInput);
          if (project) {
            target = {
              title: formatAppPageTitle(page.title, tool),
              arguments: casePageArgs(owner, project.desk, project.key),
            };
          }
        }
        if (!target) {
          if (revision === "live" || page.sidebar) return undefined;
          const result = get(
            orchestrationEnvironment.turnItem({
              environmentId,
              input: { threadId: sourceThreadId, itemId, revision },
            }),
          );
          const item = AsyncResult.getOrElse(result, () => null)?.item;
          if (item?.type !== "dynamic_tool" || item.status === "failed" || !hasResult(item.output))
            return undefined;
          const data = item.output.result.structuredContent;
          const [record] = owner && !owner.showPropertyTool ? decodeProjectCase(data) : [];
          target = hasLink(data)
            ? data.pageLink
            : owner && record && !record.deletedAt
              ? { title: record.title, arguments: casePageArgs(owner, record.desk, record.key) }
              : server === "executor"
                ? legacyProjectLink(tool, data)
                : undefined;
          if (!target) return undefined;
        }
        return mcpAppResourceContextRecord(
          { environmentId, appId: app.id, pageTool: tool, arguments: target.arguments },
          target.title,
        );
      };
      return [id, resolve()] as const;
    });
  }).pipe(
    Atom.withEquality(Equal.equals),
    Atom.map((rows) => {
      if (!rows.length) return undefined;
      const records = new Map(rows);
      return (entry: AppEntry) => records.get(entry.id);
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
  const apps: LinkEntry[] = [];
  if (settings && server) {
    for (const entry of entries) {
      if (entry.kind !== "mcp-app" || entry.mcpApp.server !== server || isBoard(entry)) continue;
      const id = pageAppId(entry.mcpApp.tool);
      if (settings.hidden.includes(id)) continue;
      ids.add(id);
      const { itemId, sourceThreadId, revision, toolInput, mcpApp } = entry;
      apps.push({ id: entry.id, itemId, sourceThreadId, revision, toolInput, mcpApp });
    }
  }
  const resolve = useAtomValue(
    chatPages({ environmentId, server, ids: [...ids].sort(), entries: apps }),
  );
  return (entry: AppEntry) => (isBoard(entry) ? null : resolve?.(entry));
}
