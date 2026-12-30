import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  awaitAtomResult,
  environmentSessionGenerationAtom,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  parseExecutorDeskScope,
  ProjectId,
  ScopedThreadRef,
  ThreadIssueKey,
  threadIssueKeysEqual,
  type EnvironmentId,
  type InitialThreadIssue,
  type McpAppCallToolInput,
  type McpAppPagesApp,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { resolveStorage, type StateStorage } from "../lib/storage";
import { mcpAppPages, mcpAppPagesConnectionKey } from "../mcpAppPages/state";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { readThreadShell } from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { mcpAppEnvironment } from "../state/mcpApps";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { onPropertyCreated } from "./propertyEnrichment";
import {
  decodeProjectFileAccess,
  decodeProjectCase,
  type ProjectCase,
  findPropertyApp,
  isExecutorAppLink,
  linkedCase,
  ROOT_VIEW,
  type PlanaSidebarView,
  type ProjectFileTarget,
} from "./projectSidebar.logic";
import { clearCachedSidebar, readCachedSidebarCatalog } from "./sidebarCache";
import { STARTING_LOOK } from "./startingLook";

const PendingCaseLink = Schema.Struct({
  threadRef: ScopedThreadRef,
  projectId: ProjectId,
  key: ThreadIssueKey,
  url: Schema.String,
  displayKey: Schema.String,
  title: Schema.String,
});
export type PendingCaseLink = typeof PendingCaseLink.Type;

const StoredCaseLinks = Schema.Array(
  Schema.Struct({ link: PendingCaseLink, requestedAt: Schema.Number }),
);
type StoredCaseLinks = typeof StoredCaseLinks.Type;
const decodeStoredCaseLinks = Schema.decodeUnknownOption(Schema.fromJsonString(StoredCaseLinks));

export const PENDING_CASE_LINKS_STORAGE_KEY = "plana:case-links:pending:v1";
export const PENDING_CASE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CASE_LINK_ATTEMPTS = 3;

const linkId = (link: PendingCaseLink) => scopedThreadKey(link.threadRef);
const issueForLink = ({ key, url, displayKey, title }: PendingCaseLink): InitialThreadIssue => ({
  ...key,
  url,
  displayKey,
  title,
});

export function createCaseLinkAtoms(options: {
  readonly threadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "issues"> | null>;
  readonly linkCase: (
    registry: AtomRegistry.AtomRegistry,
    link: PendingCaseLink,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly storage?: StateStorage;
  readonly now?: () => number;
}) {
  const storage =
    options.storage ??
    resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
  const now = options.now ?? Date.now;
  const failures = new Map<string, number>();

  const pending = Atom.writable(
    (): StoredCaseLinks => {
      const raw = storage.getItem(PENDING_CASE_LINKS_STORAGE_KEY);
      if (typeof raw !== "string") return [];
      const cutoff = now() - PENDING_CASE_LINK_TTL_MS;
      return Option.getOrElse(decodeStoredCaseLinks(raw), () => []).filter(
        ({ link, requestedAt }) =>
          requestedAt > cutoff ||
          useComposerDraftStore.getState().getDraftSessionByRef(link.threadRef)?.projectId ===
            link.projectId,
      );
    },
    (ctx, next: StoredCaseLinks) => {
      ctx.setSelf(next);
      if (next.length === 0) storage.removeItem(PENDING_CASE_LINKS_STORAGE_KEY);
      else storage.setItem(PENDING_CASE_LINKS_STORAGE_KEY, JSON.stringify(next));
    },
  ).pipe(Atom.keepAlive, Atom.withLabel("plana:case-links:pending"));

  const clear = (
    registry: AtomRegistry.AtomRegistry,
    threadRef: ScopedThreadRef,
    before?: StoredCaseLinks,
  ) => {
    const id = scopedThreadKey(threadRef);
    const current = registry.get(pending);
    if (current.some((entry) => linkId(entry.link) === id && (!before || before.includes(entry)))) {
      failures.delete(id);
      registry.set(
        pending,
        current.filter((entry) => linkId(entry.link) !== id),
      );
    }
  };

  // A draft becomes a thread on its first send, so the link waits for the thread's shell.
  const linkWhenCreated = Atom.family((link: PendingCaseLink) =>
    Atom.make((get) => {
      const id = linkId(link);
      const stillPending = () =>
        get.registry.get(pending).some((entry) => Equal.equals(entry.link, link));
      let inFlight = false;
      get.subscribe(
        options.threadShellAtom(link.threadRef),
        (shell) => {
          if (
            inFlight ||
            !shell ||
            !stillPending() ||
            (failures.get(id) ?? 0) >= MAX_CASE_LINK_ATTEMPTS
          )
            return;
          if ((shell.issues ?? []).some((existing) => threadIssueKeysEqual(existing, link.key))) {
            clear(get.registry, link.threadRef);
            return;
          }
          inFlight = true;
          const settle = (linked: boolean) => {
            inFlight = false;
            if (!stillPending()) return;
            if (linked) clear(get.registry, link.threadRef);
            else failures.set(id, (failures.get(id) ?? 0) + 1);
          };
          void options.linkCase(get.registry, link).then(
            (result) => settle(result._tag === "Success"),
            () => settle(false),
          );
        },
        { immediate: true },
      );
      return null;
    }).pipe(Atom.withLabel(`plana:case-links:watch:${linkId(link)}`)),
  );

  const watcher = Atom.make((get) => {
    for (const entry of get(pending)) get(linkWhenCreated(entry.link));
    return null;
  }).pipe(Atom.withLabel("plana:case-links:watcher"));

  const request = (registry: AtomRegistry.AtomRegistry, link: PendingCaseLink) => {
    failures.delete(linkId(link));
    registry.update(pending, (current) => [
      ...current.filter((entry) => linkId(entry.link) !== linkId(link)),
      { link, requestedAt: now() },
    ]);
  };

  const forDraft = (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    projectId: ProjectId,
  ) => {
    const id = scopedThreadKey(ref);
    return registry
      .get(pending)
      .find(({ link }) => linkId(link) === id && link.projectId === projectId)?.link;
  };

  return { pending, watcher, request, clear, forDraft };
}

export const caseLinks = createCaseLinkAtoms({
  threadShellAtom: environmentThreadShells.threadShellAtom,
  linkCase: (registry, link) =>
    runAtomCommand(registry, threadEnvironment.linkIssue, {
      environmentId: link.threadRef.environmentId,
      input: {
        threadId: link.threadRef.threadId,
        ...issueForLink(link),
        projectId: link.projectId,
        source: "manual",
      },
    }),
});

export function initialCaseLink(
  registry: AtomRegistry.AtomRegistry,
  ref: ScopedThreadRef,
  projectId: ProjectId,
): { initialIssue?: InitialThreadIssue } {
  const link = caseLinks.forDraft(registry, ref, projectId);
  return link ? { initialIssue: issueForLink(link) } : {};
}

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

export const activeCaseResult = (
  environmentId: EnvironmentId,
  app: string,
  desk: string,
  key: string,
) => caseResults(JSON.stringify([environmentId, app, desk, key]));
const caseResults = Atom.family((_scope: string) =>
  Atom.make<{ readonly case: unknown } | null>(null),
);

const isPageArguments = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isPageProject = Schema.is(
  Schema.Struct({
    app: Schema.NonEmptyString,
    desk: Schema.NonEmptyString,
    key: Schema.NonEmptyString,
  }),
);

export function caseResultForPage(environmentId: EnvironmentId, pageTool: string, input: unknown) {
  const app = pageAppId(pageTool);
  if (pageTool !== `${app}.show_case` || !isPageArguments(input)) return null;
  const { desk, key } = input;
  return typeof desk === "string" && typeof key === "string"
    ? activeCaseResult(environmentId, app, desk, key)
    : null;
}

export function enterPlanaPage(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  pageTool: string,
  input: unknown,
) {
  const args = isPageArguments(input) ? input : undefined;
  const owner = pageAppId(pageTool);
  const isCase = pageTool === `${owner}.show_case`;
  const project = isCase
    ? { app: owner, desk: args?.desk, key: args?.key }
    : pageTool === `${owner}.show_files`
      ? { app: owner, desk: args?.desk, key: args?.caseKey }
      : args?.project;
  if (!isPageProject(project)) {
    if (isCase || pageTool === `${owner}.overview`) {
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
  const hosted =
    STARTING_LOOK !== null && (settings === null || settings.mcpAppPages.server === "executor");
  const result = get(mcpAppPages.pages({ environmentId, input: hosted ? { rowApps: [] } : {} }));
  if (result._tag !== "Success" || result.value._tag !== "ready") {
    if (
      !STARTING_LOOK ||
      (settings && settings.mcpAppPages.server !== "executor") ||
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
  const detail = mcpAppPages.sidebarRows(get, { environmentId, rowApps }, pages.server);
  const shown = detail
    ? visible.map((entry) => {
        const rows = detail.get(entry.id);
        return rows ? { ...entry, rows } : entry;
      })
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
  if (result._tag !== "Success" || result.value.isError) return null;
  const { input, environmentId } = request;
  if ("pageTool" in input && "name" in input)
    onPropertyCreated(
      registry,
      environmentId,
      pageAppId(input.pageTool),
      input.name,
      result.value.structuredContent,
    );
  return result.value;
}

const readCategories = Schema.decodeUnknownOption(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ key: Schema.String, category: Schema.NonEmptyString })),
  }),
);

export async function categorizeFiles(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: string,
  items: ReadonlyArray<{ key: string; preview: string }>,
) {
  const result = await invoke(registry, {
    environmentId,
    input: {
      pageTool: app + ".show_files",
      name: app + ".files.categorize",
      arguments: { items },
    },
  });
  const parsed = readCategories(result?.structuredContent);
  if (Option.isNone(parsed)) return null;
  const keys = new Set(parsed.value.items.map((item) => item.key));
  if (keys.size) refreshApp(registry, environmentId, app);
  return keys;
}

const appToolResult = Atom.family((request: PageRequest) =>
  Atom.make((get) => {
    const {
      environmentId,
      input: { pageTool, name, arguments: args },
    } = request;
    const guarded =
      name === pageAppId(pageTool) + ".show_files" ||
      name === pageAppId(pageTool) + ".properties.suggest" ||
      name.endsWith(".artifacts.library");
    if (guarded) get(mcpAppPages.catalogChanges(environmentId));
    get(mcpAppPages.changesFor(environmentId));
    get(mcpAppPages.changesFor(environmentId, pageAppId(pageTool)));
    get(pagesConnection(environmentId));
    get(environmentSessionGenerationAtom(connectionAtomRuntime, environmentId));
    return Effect.promise(() =>
      invoke(
        get.registry,
        guarded
          ? { environmentId, input: { pageTool, readOnlyName: name, arguments: args } }
          : { environmentId, input: { ...request.input, structuredOnly: true } },
      ),
    );
  }).pipe(
    Atom.setIdleTTL(request.input.name.endsWith(".properties.suggest") ? 0 : "5 minutes"),
    Atom.withLabel(`plana:app-tool:${request.input.name}`),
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

const pageFlags = [
  "supportsPropertyUpdates",
  "supportsPropertyLookup",
  "supportsProjectDeletion",
] as const;

const pageChain = Atom.family((key: PageRequest) =>
  Atom.make((get) => {
    const limit = get(pageLimits(key));
    let request = appToolResult(key);
    const seen = new Set<string>();
    const items: unknown[] = [];
    let lastPage: Record<string, unknown> | undefined;
    const permissions: Partial<Record<(typeof pageFlags)[number], boolean>> = {};
    for (;;) {
      const result = AsyncResult.map(
        get(request),
        (value): unknown => value?.structuredContent ?? null,
      );
      const page = result._tag === "Success" ? result.value : null;
      if (!page || typeof page !== "object" || !("items" in page) || !Array.isArray(page.items)) {
        return lastPage
          ? {
              result: AsyncResult.success({ ...lastPage, items }, { waiting: result.waiting }),
              retry: request,
            }
          : { result };
      }
      // An omitted flag on a later cursor must not undo an earlier denial.
      for (const flag of pageFlags) {
        if (Object.hasOwn(page, flag)) {
          permissions[flag] = permissions[flag] !== false && Reflect.get(page, flag) === true;
        }
      }
      items.push(...page.items);
      const cursor = "nextCursor" in page ? page.nextCursor : null;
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

export const localDocumentsEnabled =
  import.meta.env.DEV &&
  !!import.meta.env.VITE_HOSTED_APP_CHANNEL &&
  typeof location !== "undefined" &&
  ["localhost", "127.0.0.1"].includes(location.hostname);

export const sharedDocumentAppId = "cpamp-trial";
const stagingOrigin = "https://staging.dashboard.planasolutions.ai";
export const stagingDocumentsEnabled =
  import.meta.env.VITE_HOSTED_APP_URL === stagingOrigin &&
  typeof location !== "undefined" &&
  location.origin === stagingOrigin;

export const documentLibraryTool = (app: Pick<McpAppPagesApp, "id">) =>
  app.id + ".artifacts.library";

export function hasDocumentLibrary(app: McpAppPagesApp) {
  const tool = documentLibraryTool(app);
  return app.pages.some((page) => page.sidebar && page.pageTool === tool);
}

export function documentApp(apps: ReadonlyArray<McpAppPagesApp>, primaryAppId: string) {
  const library = (id: string) =>
    apps.find(
      (app) =>
        app.id === id &&
        hasDocumentLibrary(app) &&
        app.pages.some((page) => page.pageTool === app.id + ".artifacts.open" && page.readOnly),
    );
  const shared =
    primaryAppId === sharedDocumentAppId && (stagingDocumentsEnabled || localDocumentsEnabled)
      ? library(sharedDocumentAppId)
      : undefined;
  return stagingDocumentsEnabled ? shared : (shared ?? library("arbetsdokument-local"));
}

function refreshApp(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: string,
) {
  clearCachedSidebar(environmentId);
  mcpAppPages.applyPagesChanged(registry, environmentId, { app });
}

async function loadOriginalThread(
  registry: AtomRegistry.AtomRegistry,
  { environmentId, threadId }: ScopedThreadRef,
) {
  const matches = (entry: { id: string }) => entry.id === threadId;
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const family = orchestrationEnvironment.threadFamily({ environmentId, input: { threadId } });
      const original = (yield* awaitAtomResult(registry, family)).threads.find(matches);
      if (original) return original;
      // The family excludes archived originals. Deleted originals have no links to inherit.
      const archive = orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} });
      return (yield* awaitAtomResult(registry, archive, { refresh: true })).threads.find(matches);
    }),
  );
  if (result._tag === "Failure") throw Error();
  return result.value;
}

export async function readThreadProject(
  registry: AtomRegistry.AtomRegistry,
  ref: ScopedThreadRef,
  { appId, shown }: { appId: string; shown: ReadonlyArray<McpAppPagesApp> },
) {
  const thread = readThreadShell(ref) ?? (await loadOriginalThread(registry, ref));
  const links = thread?.issues?.filter((issue) => isExecutorAppLink(issue, null));
  const link = linkedCase(links, appId);
  const desk = link && parseExecutorDeskScope(link.scope);
  if (!link || !desk || (desk.app !== appId && !findPropertyApp(shown, desk.app))) return null;
  return { ...desk, key: link.key };
}

export async function saveAnswer(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: McpAppPagesApp,
  answer: {
    name: string;
    source: string;
    project?: { app: string; desk: string; key: string };
    text: string;
    visualizations: ReadonlyArray<{ title: string; body: string }>;
  },
) {
  const catalog = registry.get(planaCatalog);
  if (
    !catalog?.app ||
    catalog.environmentId !== environmentId ||
    documentApp(catalog.shown, catalog.app.id)?.id !== app.id
  )
    return false;
  const result = await invoke(registry, {
    environmentId,
    input: {
      pageTool: documentLibraryTool(app),
      name: app.id + ".artifacts.save_answer",
      arguments:
        app.id === sharedDocumentAppId ? { ...answer, visibility: "Organisation" } : answer,
    },
  });
  const doc = result?.structuredContent;
  if (!doc || typeof doc !== "object" || !("id" in doc) || typeof doc.id !== "string" || !doc.id)
    return false;
  refreshApp(registry, environmentId, app.id);
  return true;
}

const suggestion = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  kind: Schema.Literals(["property", "address"]),
});
const readSuggestions = Schema.decodeUnknownOption(
  Schema.Struct({ items: Schema.Array(suggestion) }),
);
export type PropertySuggestion = typeof suggestion.Type;

export function decodePropertySuggestions(page: unknown) {
  const parsed = readSuggestions(page);
  return Option.isSome(parsed) ? parsed.value.items : null;
}

export async function checkProperty(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: { readonly id: string; readonly showPropertyTool: string },
  title: string,
  selection: (PropertySuggestion & { query: string }) | null,
) {
  const result = await invoke(registry, {
    environmentId,
    input: {
      pageTool: app.showPropertyTool,
      readOnlyName: app.id + ".properties.check",
      arguments: {
        title,
        ...(selection && {
          selection: { query: selection.query, kind: selection.kind, id: selection.id },
        }),
      },
    },
  });
  const data = result?.structuredContent;
  return data &&
    typeof data === "object" &&
    "duplicate" in data &&
    typeof data.duplicate === "boolean"
    ? data.duplicate
    : null;
}

export async function saveProperty(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: { readonly id: string; readonly showPropertyTool: string },
  change:
    | {
        readonly title: string;
        readonly sourceFolder?: string;
        readonly selection?: {
          readonly kind: PropertySuggestion["kind"];
          readonly query: string;
          readonly id: string;
        };
      }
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
  const data = result.structuredContent;
  if (
    !("id" in change) &&
    data &&
    typeof data === "object" &&
    "id" in data &&
    typeof data.id === "string" &&
    data.id
  )
    return { id: data.id };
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
    | {
        readonly action: "update";
        readonly title?: string;
        readonly body?: string;
        readonly projectDetails?: ProjectCase["projectDetails"];
      }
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
