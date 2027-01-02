import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { mcpAppEnvironment } from "../state/mcpApps";
import { useEnvironmentQuery } from "../state/query";
import type { McpAppToolCall } from "../components/chat/McpAppFrame";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { ExecutorCaseArguments, McpAppProjectRef, type EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { sidebarCatalog } from "../mcpAppPages/pageLinks";
import { mcpAppPages, readPageData, type PageRead } from "../mcpAppPages/state";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import {
  decodeListPage,
  projectFromPage,
  findPropertyApp,
  ROOT_VIEW,
  type PlanaSidebarView,
  type ProjectFileTarget,
} from "./projectSidebar.logic";
import { readCachedSidebarCatalog } from "./sidebarCache";
import { isHostedExecutorPages, STARTING_LOOK } from "./startingLook";
import { EXECUTOR_MCP_SERVER } from "@t3tools/shared/planaExecutor";

const sidebarViews = Atom.family((scope: string) =>
  Atom.make<PlanaSidebarView>(ROOT_VIEW).pipe(
    Atom.keepAlive,
    Atom.withLabel(`plana:sidebar-view:${scope}`),
  ),
);
export const planaSidebarView = (environmentId: EnvironmentId, appId: string) =>
  sidebarViews(`${environmentId}:${appId}`);

export const projectPageFile = Atom.make<
  (ProjectFileTarget & { readonly environmentId: EnvironmentId }) | null
>(null);

// A visible case refreshes in place. Keep its header until the replacement arrives.
export const visibleCaseCall = Atom.make<McpAppToolCall | null>(null).pipe(Atom.keepAlive);

// The current case frame's own result, so the sidebar header needs no second read.
export const activeCaseResult = Atom.family(
  ({
    environmentId,
    app,
    desk,
    key,
  }: McpAppProjectRef & { readonly environmentId: EnvironmentId }) =>
    Atom.make((get) => {
      const frame = get(mcpAppPages.framePool).find((entry) => {
        const args = entry.toolCall.arguments;
        return (
          entry.environmentId === environmentId &&
          entry.pageTool === `${app}.show_case` &&
          isCaseArguments(args) &&
          args.desk === desk &&
          args.key === key &&
          (get(visibleCaseCall) === entry.toolCall ||
            entry.refreshGeneration === get(mcpAppPages.refreshGeneration(entry)))
        );
      });
      const result = frame?.toolCall.result;
      return result?.isError
        ? undefined
        : projectFromPage(result?.structuredContent, { desk, key });
    }).pipe(Atom.withLabel(`plana:case-result:${app}:${desk}:${key}`)),
);

const isPageArguments = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isPageProject = Schema.is(McpAppProjectRef);
const isCaseArguments = Schema.is(ExecutorCaseArguments);

export const isCasePage = (pageTool: string, input: unknown): input is ExecutorCaseArguments =>
  pageTool === `${pageAppId(pageTool)}.show_case` && isCaseArguments(input);

export function pageProject(pageTool: string, input: unknown) {
  if (!isPageArguments(input)) return;
  const app = pageAppId(pageTool);
  const project =
    pageTool === `${app}.show_case`
      ? { app, desk: input.desk, key: input.key }
      : pageTool === `${app}.show_files`
        ? { app, desk: input.desk, key: input.caseKey }
        : input.project;
  return isPageProject(project) ? project : undefined;
}

export function enterPlanaPage(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  pageTool: string,
  input: unknown,
) {
  const project = pageProject(pageTool, input);
  if (!project) {
    const owner = pageAppId(pageTool);
    if (pageTool === `${owner}.show_case` || pageTool === `${owner}.overview`) {
      registry.set(planaSidebarView(environmentId, owner), ROOT_VIEW);
    }
    return;
  }
  const { app, desk, key } = project;
  const view = planaSidebarView(environmentId, app);
  const current = registry.get(view);
  if (current._tag === "project" && current.desk === desk && current.caseKey === key) return;
  registry.set(view, { _tag: "project", desk, caseKey: key, title: `#${key}` });
}

const isConnectionTransientError = Schema.is(ConnectionTransientError);

export const planaCatalogFor = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => readPlanaCatalog(get, environmentId)),
);

export const planaCatalog = Atom.make((get) =>
  get(planaCatalogFor(get(globalEnvironmentIdAtom))),
).pipe(Atom.withLabel("plana:catalog"));

function cachedCatalog(environmentId: EnvironmentId, hidden: readonly string[] = []) {
  const pages = readCachedSidebarCatalog(environmentId);
  if (!pages) return;
  const catalog = sidebarCatalog(environmentId, pages, hidden);
  const app = findPropertyApp(catalog.shown);
  // Cached pages cannot authorize a row lookup before the live catalog arrives.
  if (app) return { ...catalog, app, rowApps: undefined, livePages: undefined, loading: true };
}

function pendingCatalog(environmentId: EnvironmentId, loading: boolean) {
  return { environmentId, app: null, loading, livePages: undefined, shown: [] };
}

function readPlanaCatalog(get: Atom.AtomContext, environmentId: EnvironmentId | null) {
  if (environmentId === null) {
    if (!STARTING_LOOK) return null;
    const [only, other] = enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom));
    if (!only || other) return null;
    return cachedCatalog(only) ?? pendingCatalog(only, true);
  }
  get(mcpAppPages.pagesChangedListener(environmentId));
  const settings = get(serverEnvironment.settingsValueAtom(environmentId));
  const hosted = isHostedExecutorPages(settings);
  const result = get(mcpAppPages.pages({ environmentId, input: hosted ? { rowApps: [] } : {} }));
  if (result._tag !== "Success" || result.value._tag !== "ready") {
    if (
      !STARTING_LOOK ||
      (settings && settings.mcpAppPages.server !== EXECUTOR_MCP_SERVER) ||
      (result._tag === "Success" && result.value._tag === "off")
    )
      return null;
    const reconnecting =
      result._tag === "Failure" && isConnectionTransientError(Cause.squash(result.cause));
    const loading = AsyncResult.isInitial(result) || result.waiting || reconnecting;
    if (loading) {
      const cached = cachedCatalog(environmentId, settings?.mcpAppPages.hidden);
      if (cached) return cached;
    }
    return pendingCatalog(environmentId, loading);
  }
  const catalog = sidebarCatalog(environmentId, result.value, settings?.mcpAppPages.hidden ?? []);
  // Until settings hydrate on the next launch, the cache alone determines visibility.
  const livePages =
    hosted && settings
      ? { ...result.value, apps: catalog.shown, rowApps: catalog.rowApps ?? [] }
      : undefined;
  const app = findPropertyApp(catalog.shown);
  if (!app && !hosted) return null;
  if (!app && !settings) return pendingCatalog(environmentId, true);
  return { ...catalog, app, loading: false, livePages, rowApps: livePages?.rowApps };
}

export const planaChatEnvironment = Atom.map(
  planaCatalog,
  (catalog) => catalog?.environmentId ?? null,
);

export function projectCaseRead(
  environmentId: EnvironmentId,
  app: { id: string; showCaseTool: string },
  desk: string,
  key: string,
) {
  return readPageData({
    environmentId,
    input: {
      pageTool: app.showCaseTool,
      readOnlyName: app.id + ".page.cases.get",
      arguments: { desk, key },
    },
  });
}

const sidebarItems = Atom.family((key: PageRead) => {
  const pageCount = Atom.make(1);
  return Atom.make((get) => {
    const limit = get(pageCount);
    const registry = get.registry;
    const items: unknown[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let hasClosed = false;
    for (;;) {
      const request = readPageData(
        cursor
          ? { ...key, input: { ...key.input, arguments: { ...key.input.arguments, cursor } } }
          : key,
      );
      const result = get(request);
      const page = decodeListPage(AsyncResult.getOrElse(result, () => null)?.structuredContent);
      const loading = AsyncResult.isInitial(result) || result.waiting;
      if (!page) {
        return {
          result: AsyncResult.success(cursor ? { items, hasClosed, nextCursor: cursor } : null, {
            waiting: loading,
          }),
          more: () => registry.refresh(request),
        };
      }
      if (!cursor) hasClosed = page.hasClosed === true;
      items.push(...page.items);
      const next = page.nextCursor;
      cursor = typeof next === "string" && next && !seen.has(next) ? next : undefined;
      if (!cursor || seen.size + 1 >= limit) {
        return {
          result: AsyncResult.success(
            { items, hasClosed, nextCursor: cursor ?? null },
            { waiting: loading },
          ),
          more: () => registry.set(pageCount, limit + 1),
        };
      }
      seen.add(cursor);
    }
  }).pipe(Atom.withLabel(`plana:pages:${key.input.readOnlyName}`));
});

const pageResults = Atom.family((key: PageRead) =>
  Atom.map(sidebarItems(key), (state): AsyncResult.AsyncResult<unknown> => state.result),
);
export const appTool = (
  environmentId: EnvironmentId,
  pageTool: string,
  readOnlyName: string,
  args: Readonly<Record<string, unknown>>,
) => pageResults({ environmentId, input: { pageTool, readOnlyName, arguments: args } });

export function showMoreItems(registry: AtomRegistry.AtomRegistry, key: PageRead) {
  const { result, more } = registry.get(sidebarItems(key));
  if (!result.waiting) more();
}

function intakeTarget(app: string, action: "register" | "dispatched") {
  return { pageTool: app + ".show_case", name: app + ".intake." + action };
}

export function useFolderIntakeAvailable(environmentId: EnvironmentId, app: string | null) {
  const register = useEnvironmentQuery(
    app
      ? mcpAppEnvironment.toolInfoQuery({ environmentId, input: intakeTarget(app, "register") })
      : null,
  );
  const dispatched = useEnvironmentQuery(
    app
      ? mcpAppEnvironment.toolInfoQuery({ environmentId, input: intakeTarget(app, "dispatched") })
      : null,
  );
  return register.data?.callable && dispatched.data?.callable;
}

export async function folderIntake(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: string,
  action: "register" | "dispatched",
  args: { id: string; orgId?: string; paths?: string[] },
) {
  const command = mcpAppEnvironment.callTool;
  const result = await runAtomCommand(
    registry,
    command,
    {
      environmentId,
      input: { ...intakeTarget(app, action), arguments: args },
    },
    { label: command.label, reportFailure: false, reportDefect: true },
  );
  if (result._tag !== "Success" || result.value.isError) return null;
  const data = result.value.structuredContent;
  return data &&
    typeof data === "object" &&
    "id" in data &&
    data.id === args.id &&
    "dispatched" in data &&
    typeof data.dispatched === "boolean"
    ? {
        dispatched: data.dispatched,
        context: "context" in data && isPageArguments(data.context) ? data.context : null,
      }
    : null;
}
