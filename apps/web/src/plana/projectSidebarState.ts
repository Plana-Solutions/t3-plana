import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  createEnvironmentRpcCommand,
  environmentSessionGenerationAtom,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  ProjectId,
  ScopedThreadRef,
  ThreadIssueKey,
  threadIssueKeysEqual,
  WS_METHODS,
  type EnvironmentId,
  type InitialThreadIssue,
  type McpAppCallToolInput,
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
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import {
  decodeProjectFileAccess,
  decodeProjectCase,
  findPropertyApp,
  ROOT_VIEW,
  type PlanaSidebarView,
  type ProjectFileTarget,
} from "./projectSidebar.logic";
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

  const clear = (registry: AtomRegistry.AtomRegistry, threadRef: ScopedThreadRef) => {
    const id = scopedThreadKey(threadRef);
    failures.delete(id);
    const current = registry.get(pending);
    if (current.some((entry) => linkId(entry.link) === id)) {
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

export const planaCatalog = Atom.make((get) => {
  const environmentId = get(globalEnvironmentIdAtom);
  if (environmentId === null) {
    if (!STARTING_LOOK) return null;
    const [only, other] = enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom));
    return only && !other ? { environmentId: only, app: null, loading: true } : null;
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
    return {
      environmentId,
      app: null,
      catalogOnly: hosted,
      loading: AsyncResult.isInitial(result) || result.waiting || reconnecting,
    };
  }
  const pages = result.value;
  const hidden = settings?.mcpAppPages.hidden ?? [];
  const visible = pages.apps.filter((app) => !hidden.includes(app.id));
  const app = findPropertyApp(visible);
  if (!app) return null;
  // The property app has dedicated project and property lists. Only add-ons need generic rows.
  const rowApps = pages.rowApps?.filter((id) => id !== app.id && !hidden.includes(id));
  if (!rowApps?.length) return { environmentId, pages, hidden, shown: visible, app };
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
  return { environmentId, pages, hidden, shown, app };
}).pipe(Atom.withLabel("plana:catalog"));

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

const callTool = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:plana:app-tool",
  tag: WS_METHODS.mcpAppsCallTool,
});

type PageRequest = {
  readonly environmentId: EnvironmentId;
  readonly input: Extract<McpAppCallToolInput, { pageTool: string; name: string }>;
};

async function invoke(
  registry: AtomRegistry.AtomRegistry,
  request: { environmentId: EnvironmentId; input: McpAppCallToolInput },
) {
  const result = await runAtomCommand(registry, callTool, request, { reportFailure: false });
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
      items.push(...page.items);
      const cursor = "nextCursor" in page ? page.nextCursor : null;
      const more = typeof cursor === "string" && cursor.length > 0 && !seen.has(cursor);
      if (!more || seen.size + 1 >= limit) {
        return {
          result: AsyncResult.success(
            { ...page, items, nextCursor: more ? cursor : null },
            { waiting: result.waiting },
          ),
        };
      }
      lastPage = { ...page, nextCursor: cursor };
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

const decodePropertyMatches = Schema.decodeUnknownOption(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ title: Schema.String })),
    nextCursor: Schema.optional(Schema.String),
  }),
);

export async function createProperty(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: { readonly id: string; readonly showPropertyTool: string },
  title: string,
): Promise<"created" | "duplicate" | "failed"> {
  const request = (action: "list" | "create", args: Record<string, unknown>) =>
    invoke(registry, {
      environmentId,
      input: {
        pageTool: app.showPropertyTool,
        name: `${app.id}.properties.${action}`,
        arguments: args,
      },
    });
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await request("list", {
      query: title,
      includeArchived: true,
      ...(cursor ? { cursor } : {}),
    });
    const page = decodePropertyMatches(result?.structuredContent);
    if (Option.isNone(page)) return "failed";
    if (page.value.items.some((item) => item.title.trim().toLowerCase() === title.toLowerCase()))
      return "duplicate";
    cursor = page.value.nextCursor;
    if (cursor && seen.has(cursor)) return "failed";
    if (cursor) seen.add(cursor);
  } while (cursor);
  if (!(await request("create", { title }))) return "failed";
  mcpAppPages.applyPagesChanged(registry, environmentId, { app: app.id });
  return "created";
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
  mcpAppPages.applyPagesChanged(registry, environmentId, { app: app.id });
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
  mcpAppPages.applyPagesChanged(registry, environmentId, { app: appId });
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
