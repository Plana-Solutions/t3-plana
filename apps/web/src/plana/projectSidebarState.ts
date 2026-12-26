import type { McpAppToolCall } from "../components/chat/McpAppFrame";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  environmentSessionGenerationAtom,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  ExecutorCaseArguments,
  McpAppProjectRef,
  type EnvironmentId,
  type McpAppCallToolInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { sidebarCatalog } from "../mcpAppPages/pageLinks";
import { mcpAppPages, mcpAppPagesConnectionKey } from "../mcpAppPages/state";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { mcpAppEnvironment } from "../state/mcpApps";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import {
  decodeListPage,
  decodeProjectFileAccess,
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
  }: {
    readonly environmentId: EnvironmentId;
    readonly app: string;
    readonly desk: string;
    readonly key: string;
  }) =>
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
      ? { ...result.value, apps: catalog.shown, rowApps: catalog.rowApps }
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

const pagesConnection = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    return settings === null ? null : mcpAppPagesConnectionKey(settings);
  }).pipe(Atom.withLabel(`plana:pages-connection:${environmentId}`)),
);

type PageRequest = {
  readonly environmentId: EnvironmentId;
  readonly input: Extract<McpAppCallToolInput, { readOnlyName: string }>;
};

async function invoke(registry: AtomRegistry.AtomRegistry, request: PageRequest) {
  const result = await runAtomCommand(registry, mcpAppEnvironment.callTool, request, {
    reportFailure: false,
    label: "environment-command:plana:app-tool",
  });
  return result._tag === "Success" && !result.value.isError ? result.value : null;
}

const appToolResult = Atom.family((request: PageRequest) =>
  Atom.make((get) => {
    const {
      environmentId,
      input: { pageTool },
    } = request;
    get(mcpAppPages.catalogChanges(environmentId));
    get(mcpAppPages.changesFor(environmentId));
    get(mcpAppPages.changesFor(environmentId, pageAppId(pageTool)));
    get(pagesConnection(environmentId));
    get(environmentSessionGenerationAtom(connectionAtomRuntime, environmentId));
    return Effect.promise(() => invoke(get.registry, request));
  }).pipe(
    Atom.setIdleTTL("5 minutes"),
    Atom.withLabel(`plana:app-tool:${request.input.readOnlyName}`),
  ),
);

export function projectCaseRead(
  environmentId: EnvironmentId,
  app: { id: string; showCaseTool: string },
  desk: string,
  key: string,
) {
  return appToolResult({
    environmentId,
    input: {
      pageTool: app.showCaseTool,
      readOnlyName: app.id + ".page.cases.get",
      arguments: { desk, key },
    },
  });
}

const pageLimits = Atom.family((key: PageRequest) =>
  Atom.make(1).pipe(Atom.withLabel(`plana:page-limit:${key.input.readOnlyName}`)),
);

const pageChain = Atom.family((key: PageRequest) =>
  Atom.make((get) => {
    const limit = get(pageLimits(key));
    let request = appToolResult(key);
    const seen = new Set<string>();
    const items: unknown[] = [];
    let lastPage: { hasClosed: boolean; nextCursor: string } | undefined;
    for (;;) {
      const result = AsyncResult.map(
        get(request),
        (value): unknown => value?.structuredContent ?? null,
      );
      const raw = result._tag === "Success" ? result.value : null;
      const page = decodeListPage(raw);
      if (!page) {
        return lastPage
          ? {
              result: AsyncResult.success({ ...lastPage, items }, { waiting: result.waiting }),
              retry: request,
            }
          : { result };
      }
      items.push(...page.items);
      const hasClosed = lastPage?.hasClosed ?? page.hasClosed === true;
      const cursor = page.nextCursor;
      const more = typeof cursor === "string" && cursor.length > 0 && !seen.has(cursor);
      if (!more || seen.size + 1 >= limit) {
        return {
          result: AsyncResult.success(
            { items, hasClosed, nextCursor: more ? cursor : null },
            { waiting: result.waiting },
          ),
        };
      }
      lastPage = { hasClosed, nextCursor: cursor };
      seen.add(cursor);
      request = appToolResult({
        ...key,
        input: { ...key.input, arguments: { ...key.input.arguments, cursor } },
      });
    }
  }).pipe(Atom.withLabel(`plana:pages:${key.input.readOnlyName}`)),
);

const pagedTool = Atom.family((key: PageRequest) => Atom.map(pageChain(key), (c) => c.result));

export const appTool = (
  environmentId: EnvironmentId,
  pageTool: string,
  name: string,
  args: Readonly<Record<string, unknown>> = {},
) => pagedTool({ environmentId, input: { pageTool, readOnlyName: name, arguments: args } });

export function showMoreItems(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  pageTool: string,
  name: string,
  args: Readonly<Record<string, unknown>>,
) {
  const key = { environmentId, input: { pageTool, readOnlyName: name, arguments: args } };
  const chain = registry.get(pageChain(key));
  if (chain.result.waiting) return;
  if (chain.retry) registry.refresh(chain.retry);
  else registry.update(pageLimits(key), (count) => count + 1);
}

export async function presignProjectFile(
  registry: AtomRegistry.AtomRegistry,
  {
    environmentId,
    pageTool,
    name,
    ...args
  }: {
    readonly environmentId: EnvironmentId;
    readonly pageTool: string;
    readonly name: string;
    readonly desk: string;
    readonly caseKey: string;
    readonly key: string;
  },
) {
  const result = await invoke(registry, {
    environmentId,
    input: { pageTool, readOnlyName: name, arguments: args },
  });
  return result ? decodeProjectFileAccess(result.structuredContent, args) : null;
}
