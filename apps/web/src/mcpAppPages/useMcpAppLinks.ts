import { useAtomValue } from "@effect/atom-react";
import {
  McpAppContextObject,
  type EnvironmentId,
  type McpAppPageRow,
  type McpAppPagesApp,
} from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { assessmentPage, municipalApp } from "@t3tools/shared/planaAssessment";
import * as Arr from "effect/Array";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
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

type RowMatch = { row: McpAppPageRow | undefined };
type PageMatch = {
  page: McpAppPagesApp["pages"][number];
  owner: ReturnType<typeof findProjectApp>;
  match: RowMatch;
};

function matchRows(app: McpAppPagesApp, entries: LinkEntry[]) {
  const pages = new Map<LinkEntry, PageMatch>();
  const inputs = new Map<string, HashMap.HashMap<unknown, RowMatch>>();
  const owner = app.projectTool ? findProjectApp([app]) : null;
  let remaining = 0;
  for (const entry of entries) {
    const { tool, resourceUri } = entry.mcpApp;
    const page = app.pages.find((p) => p.pageTool === tool && p.resourceUri === resourceUri);
    if (!page?.readOnly) continue;
    const { toolInput } = entry;
    if (entries.length === 1) {
      const row = app.rows.find(
        (row) => row.pageTool === tool && Equal.equals(row.arguments, toolInput),
      );
      pages.set(entry, { page, owner, match: { row } });
      return pages;
    }
    const wanted = inputs.get(tool) ?? HashMap.empty<unknown, RowMatch>();
    let match = Option.getOrUndefined(HashMap.get(wanted, toolInput));
    if (!match) {
      match = { row: undefined };
      inputs.set(tool, HashMap.set(wanted, toolInput, match));
      remaining++;
    }
    pages.set(entry, { page, owner, match });
  }

  // Keep only requested inputs and stop at their first row, including actions.
  if (!remaining) return pages;
  for (const row of app.rows) {
    const wanted = inputs.get(row.pageTool);
    if (!wanted) continue;
    const match = Option.getOrUndefined(HashMap.get(wanted, row.arguments));
    if (!match || match.row) continue;
    match.row = row;
    if (--remaining === 0) break;
  }
  return pages;
}

const chatPages = Atom.family(({ environmentId, server, ids, entries }: Catalog) =>
  Atom.make((get) => {
    if (!ids.length) return [];
    get(mcpAppPages.pagesChangedListener(environmentId));
    const byApp = Arr.groupBy(entries, (entry) => pageAppId(entry.mcpApp.tool));
    const pages = new Map<string, Map<LinkEntry, PageMatch> | null>();
    for (const id of ids) {
      const result = get(mcpAppPages.pages({ environmentId, input: { rowApps: [id] } }));
      if (AsyncResult.isInitial(result) && result.waiting) {
        pages.set(id, null);
        continue;
      }
      const data = AsyncResult.getOrElse(result, () => null);
      const apps = data?._tag === "ready" && data.server === server ? data.apps : [];
      const app = apps.find((entry) => entry.id === id);
      if (app) pages.set(id, matchRows(app, byApp[id] ?? []));
    }
    return entries.map((entry) => {
      const { id, mcpApp, sourceThreadId, itemId, revision } = entry;
      const resolve = () => {
        const { tool } = mcpApp;
        const appId = pageAppId(tool);
        const matches = pages.get(appId);
        if (matches === null) return null;
        const matched = matches?.get(entry);
        if (!matched) return undefined;
        const { page } = matched;
        const match = matched.match.row;
        if (match?.action) return undefined;
        let target =
          match && isContextObject(match.arguments)
            ? { title: match.title, arguments: match.arguments }
            : undefined;
        // A municipal show_case opens an editor. Link the case instead of mounting it in chat.
        const owner =
          server === "executor" && matched.owner?.showCaseTool === tool ? matched.owner : null;
        if (!target && owner && !owner.showPropertyTool) {
          const project = casePageIdentity(tool, entry.toolInput);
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
          { environmentId, appId, pageTool: tool, arguments: target.arguments },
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
