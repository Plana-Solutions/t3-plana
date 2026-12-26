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
import { mcpAppPages, mcpAppPagesConnectionKey } from "../mcpAppPages/state";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { mcpAppEnvironment } from "../state/mcpApps";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import {
  decodeListPage,
  decodeProjectFileAccess,
  decodeProjectCase,
  findPropertyApp,
  ROOT_VIEW,
  type PlanaSidebarView,
  type ProjectFileTarget,
} from "./projectSidebar.logic";
import { clearCachedSidebar, readCachedSidebarCatalog } from "./sidebarCache";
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

export const activeCaseResult = (
  environmentId: EnvironmentId,
  app: string,
  desk: string,
  key: string,
) => caseResults({ environmentId, app, desk, key });
// The current case frame's own result, so the sidebar header needs no second read.
const caseResults = Atom.family(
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
    Atom.make((get): { readonly case: unknown } | null => {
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
      if (!result || result.isError) return null;
      const data = result.structuredContent;
      return { case: data && typeof data === "object" && "case" in data ? data.case : null };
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

function readPlanaCatalog(get: Atom.AtomContext, environmentId: EnvironmentId | null) {
  if (environmentId === null) {
    if (!STARTING_LOOK) return null;
    const [only, other] = enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom));
    if (!only || other) return null;
    const cached = readCachedSidebarCatalog(only);
    if (cached) {
      const app = findPropertyApp(cached.apps);
      if (app) return { environmentId: only, pages: cached, hidden: [], shown: cached.apps, app };
    }
    return { environmentId: only, app: null, loading: true };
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
      const cached = readCachedSidebarCatalog(environmentId);
      if (cached) {
        const hidden = settings?.mcpAppPages.hidden ?? [];
        const visible = cached.apps.filter((entry) => !hidden.includes(entry.id));
        const app = findPropertyApp(visible);
        if (app) return { environmentId, pages: cached, hidden, shown: visible, app };
      }
    }
    return {
      environmentId,
      app: null,
      catalogOnly: hosted,
      loading,
    };
  }
  const pages = result.value;
  const hidden = settings?.mcpAppPages.hidden ?? [];
  const visible = pages.apps.filter((app) => !hidden.includes(app.id));
  const livePages = hosted && settings ? pages : undefined;
  const app = findPropertyApp(visible);
  if (!app)
    return hosted
      ? { environmentId, app: null, loading: false, catalogOnly: false, livePages, hidden }
      : null;
  const rowApps = pages.rowApps?.filter((id) => !hidden.includes(id));
  if (!rowApps?.length) return { environmentId, pages, hidden, shown: visible, app, livePages };
  const detail = AsyncResult.getOrElse(
    get(mcpAppPages.pages({ environmentId, input: { rowApps } })),
    () => null,
  );
  const shown =
    detail?._tag === "ready" && detail.server === pages.server
      ? visible.map((entry) =>
          rowApps.includes(entry.id)
            ? { ...entry, rows: detail.apps.find((other) => other.id === entry.id)?.rows ?? [] }
            : entry,
        )
      : visible;
  return { environmentId, pages, hidden, shown, app, livePages };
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
  readonly input: Extract<McpAppCallToolInput, { pageTool: string; name: string }>;
};

async function invoke(
  registry: AtomRegistry.AtomRegistry,
  request: { environmentId: EnvironmentId; input: McpAppCallToolInput },
) {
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
      input: { pageTool, name, arguments: args },
    } = request;
    const files = name === pageAppId(pageTool) + ".show_files";
    if (files) get(mcpAppPages.catalogChanges(environmentId));
    get(mcpAppPages.changesFor(environmentId));
    get(mcpAppPages.changesFor(environmentId, pageAppId(pageTool)));
    get(pagesConnection(environmentId));
    get(environmentSessionGenerationAtom(connectionAtomRuntime, environmentId));
    return Effect.promise(() =>
      invoke(
        get.registry,
        files
          ? { environmentId, input: { pageTool, readOnlyName: name, arguments: args } }
          : request,
      ),
    );
  }).pipe(Atom.setIdleTTL("5 minutes"), Atom.withLabel(`plana:app-tool:${request.input.name}`)),
);

export function projectCaseRead(
  environmentId: EnvironmentId,
  app: { id: string; showCaseTool: string },
  desk: string,
  key: string,
) {
  return appToolResult({
    environmentId,
    input: { pageTool: app.showCaseTool, name: app.id + ".cases.get", arguments: { desk, key } },
  });
}

export function projectFilesRead(
  environmentId: EnvironmentId,
  pageTool: string,
  name: string,
  args: Record<string, unknown>,
) {
  const app = pageAppId(pageTool);
  if (
    pageTool !== `${app}.show_case` ||
    name !== `${app}.show_files` ||
    typeof args.desk !== "string" ||
    typeof args.caseKey !== "string" ||
    (args.cursor !== undefined && typeof args.cursor !== "string") ||
    Object.keys(args).some(
      (key) => args[key] !== undefined && key !== "desk" && key !== "caseKey" && key !== "cursor",
    )
  )
    return undefined;
  return appToolResult({
    environmentId,
    input: {
      pageTool,
      name,
      arguments: {
        desk: args.desk,
        caseKey: args.caseKey,
        ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      },
    },
  });
}

const pageLimits = Atom.family((key: PageRequest) =>
  Atom.make(1).pipe(Atom.withLabel(`plana:page-limit:${key.input.name}`)),
);

const pageChain = Atom.family((key: PageRequest) =>
  Atom.make((get) => {
    const limit = get(pageLimits(key));
    let request = appToolResult(key);
    const seen = new Set<string>();
    const items: unknown[] = [];
    let lastPage: Record<string, unknown> | undefined;
    const permissions: { supportsPropertyUpdates?: boolean; supportsProjectDeletion?: boolean } =
      {};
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
      // An omitted flag on a later cursor must not undo an earlier denial.
      for (const flag of ["supportsPropertyUpdates", "supportsProjectDeletion"] as const) {
        if (Object.hasOwn(page, flag)) {
          permissions[flag] = permissions[flag] !== false && page[flag] === true;
        }
      }
      items.push(...page.items);
      const cursor = page.nextCursor;
      const more = typeof cursor === "string" && cursor.length > 0 && !seen.has(cursor);
      if (!more || seen.size + 1 >= limit) {
        return {
          result: AsyncResult.success(
            { ...page, ...permissions, items, nextCursor: more ? cursor : null },
            { waiting: result.waiting },
          ),
        };
      }
      lastPage = { ...page, ...permissions, nextCursor: cursor };
      seen.add(cursor);
      request = appToolResult({
        ...key,
        input: { ...key.input, arguments: { ...key.input.arguments, cursor } },
      });
    }
  }).pipe(Atom.withLabel(`plana:pages:${key.input.name}`)),
);

const pagedTool = Atom.family((key: PageRequest) => Atom.map(pageChain(key), (c) => c.result));

export const appTool = (
  environmentId: EnvironmentId,
  pageTool: string,
  name: string,
  args: Readonly<Record<string, unknown>> = {},
) => pagedTool({ environmentId, input: { pageTool, name, arguments: args } });

export function showMoreItems(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  pageTool: string,
  name: string,
  args: Readonly<Record<string, unknown>>,
) {
  const key = { environmentId, input: { pageTool, name, arguments: args } };
  const chain = registry.get(pageChain(key));
  if (chain.result.waiting) return;
  if (chain.retry) registry.refresh(chain.retry);
  else registry.update(pageLimits(key), (count) => count + 1);
}

function refreshApp(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: string,
) {
  clearCachedSidebar(environmentId);
  mcpAppPages.applyPagesChanged(registry, environmentId, { app });
}

export async function saveProperty(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: { readonly id: string; readonly showPropertyTool: string },
  change:
    | { readonly title: string }
    | { readonly id: string; readonly title: string }
    | { readonly id: string; readonly archived: boolean },
) {
  const result = await invoke(registry, {
    environmentId,
    input: {
      pageTool: app.showPropertyTool,
      name: `${app.id}.properties.${"id" in change ? "update" : "create"}`,
      arguments: change,
    },
  });
  if (!result) return false;
  refreshApp(registry, environmentId, app.id);
  return true;
}

export async function createBlankProject(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: { readonly id: string; readonly showCaseTool: string },
  title: string,
) {
  const result = await invoke(registry, {
    environmentId,
    input: { pageTool: app.showCaseTool, name: `${app.id}.cases.create`, arguments: { title } },
  });
  if (!result) return null;
  refreshApp(registry, environmentId, app.id);
  return decodeProjectCase(result.structuredContent)[0] ?? null;
}

export type ProjectLifecycleChange =
  | { readonly action: "setState"; readonly state: string }
  | { readonly action: "delete" | "restore" };

export async function changeProject(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  appId: string,
  project: { readonly desk: string; readonly key: string },
  change:
    | ProjectLifecycleChange
    | { readonly action: "update"; readonly title: string }
    | {
        readonly action: "linkProperties" | "unlinkProperties";
        readonly properties: readonly string[];
        readonly create?: { title: string };
      },
) {
  const { action, ...args } = change;
  const result = await invoke(registry, {
    environmentId,
    input: {
      pageTool: `${appId}.show_case`,
      name: `${appId}.cases.${action}`,
      arguments: { desk: project.desk, key: project.key, ...args },
    },
  });
  if (!result) return false;
  refreshApp(registry, environmentId, appId);
  return true;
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
    input: { pageTool, name, arguments: args },
  });
  return result ? decodeProjectFileAccess(result.structuredContent, args) : null;
}
