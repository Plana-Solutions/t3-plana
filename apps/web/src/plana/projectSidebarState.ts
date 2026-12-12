import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createEnvironmentRpcCommand,
  environmentSessionGenerationAtom,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ProjectId,
  ScopedThreadRef,
  ThreadIssueKey,
  threadIssueKeysEqual,
  WS_METHODS,
  type EnvironmentId,
  type InitialThreadIssue,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { resolveStorage, type StateStorage } from "../lib/storage";
import { mcpAppPages, mcpAppPagesConnectionKey } from "../mcpAppPages/state";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import {
  decodeProjectCase,
  decodePresignedUrl,
  ROOT_VIEW,
  type PlanaSidebarView,
} from "./projectSidebar.logic";

/** A new chat waiting to exist on the server before it can carry its project's case. */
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
/** A draft left unsent this long has been abandoned; its link is dropped. */
export const PENDING_CASE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Failed tries per link before it waits for a reload or a new request. */
export const MAX_CASE_LINK_ATTEMPTS = 3;

type LinkCase = (
  registry: AtomRegistry.AtomRegistry,
  link: PendingCaseLink,
) => Promise<AtomCommandResult<unknown, unknown>>;

const linkId = (link: PendingCaseLink) => scopedThreadKey(link.threadRef);

export function createCaseLinkAtoms(options: {
  readonly threadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "issues"> | null>;
  readonly linkCase: LinkCase;
  readonly storage?: StateStorage;
  readonly now?: () => number;
}) {
  const storage =
    options.storage ??
    resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
  const now = options.now ?? Date.now;
  const failures = new Map<string, number>();

  // Stored so a reload between opening the draft and its first send keeps the link.
  const pending = Atom.writable(
    (): StoredCaseLinks => {
      const raw = storage.getItem(PENDING_CASE_LINKS_STORAGE_KEY);
      if (typeof raw !== "string") return [];
      const cutoff = now() - PENDING_CASE_LINK_TTL_MS;
      return Option.getOrElse(decodeStoredCaseLinks(raw), () => []).filter(
        (entry) => entry.requestedAt > cutoff,
      );
    },
    (ctx, next: StoredCaseLinks) => {
      ctx.setSelf(next);
      if (next.length === 0) storage.removeItem(PENDING_CASE_LINKS_STORAGE_KEY);
      else storage.setItem(PENDING_CASE_LINKS_STORAGE_KEY, JSON.stringify(next));
    },
  ).pipe(Atom.keepAlive, Atom.withLabel("plana:case-links:pending"));

  const update = (
    registry: AtomRegistry.AtomRegistry,
    change: (current: StoredCaseLinks) => StoredCaseLinks,
  ) => registry.set(pending, change(registry.get(pending)));

  /** Drops the case a draft would have joined, so a draft reused outside its project starts loose. */
  const clear = (registry: AtomRegistry.AtomRegistry, threadRef: ScopedThreadRef) => {
    const id = scopedThreadKey(threadRef);
    const current = registry.get(pending);
    if (current.some((entry) => linkId(entry.link) === id)) {
      registry.set(
        pending,
        current.filter((entry) => linkId(entry.link) !== id),
      );
    }
  };

  // A draft becomes a thread on its first send, so the link waits for the thread's shell.
  const linkWhenCreated = Atom.family((encoded: string) =>
    Atom.make((get) => {
      const link = JSON.parse(encoded) as PendingCaseLink;
      let inFlight = false;
      get.subscribe(
        options.threadShellAtom(link.threadRef),
        (shell) => {
          const stillPending = get.registry
            .get(pending)
            .some((entry) => JSON.stringify(entry.link) === encoded);
          if (inFlight || shell === null || !stillPending) return;
          if ((failures.get(encoded) ?? 0) >= MAX_CASE_LINK_ATTEMPTS) return;
          if ((shell.issues ?? []).some((existing) => threadIssueKeysEqual(existing, link.key))) {
            clear(get.registry, link.threadRef);
            return;
          }
          inFlight = true;
          // A failed or rejected link stays pending; the thread's next shell update tries again.
          const settle = (linked: boolean) => {
            inFlight = false;
            if (linked) clear(get.registry, link.threadRef);
            else failures.set(encoded, (failures.get(encoded) ?? 0) + 1);
          };
          void options.linkCase(get.registry, link).then(
            (result) => settle(result._tag === "Success"),
            () => settle(false),
          );
        },
        { immediate: true },
      );
      return null;
    }).pipe(Atom.withLabel(`plana:case-links:watch:${encoded}`)),
  );

  /** Mount while the Plana sidebar shows; each pending link watches its own thread. */
  const watcher = Atom.make((get) => {
    for (const entry of get(pending)) get(linkWhenCreated(JSON.stringify(entry.link)));
    return null;
  }).pipe(Atom.withLabel("plana:case-links:watcher"));

  const request = (registry: AtomRegistry.AtomRegistry, link: PendingCaseLink) => {
    failures.delete(JSON.stringify(link));
    update(registry, (current) => [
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

const linkIssue = threadEnvironment.linkIssue;

export const caseLinks = createCaseLinkAtoms({
  threadShellAtom: environmentThreadShells.threadShellAtom,
  linkCase: (registry, link) =>
    runAtomCommand(registry, linkIssue, {
      environmentId: link.threadRef.environmentId,
      input: {
        threadId: link.threadRef.threadId,
        ...link.key,
        projectId: link.projectId,
        url: link.url,
        displayKey: link.displayKey,
        title: link.title,
        source: "manual",
      },
    }),
});

/** Older servers ignore the launch field. The watcher links only if the shell lacks it. */
export function initialCaseLink(
  registry: AtomRegistry.AtomRegistry,
  ref: ScopedThreadRef,
  projectId: ProjectId,
): { initialIssue?: InitialThreadIssue } {
  const link = caseLinks.forDraft(registry, ref, projectId);
  if (!link) return {};
  return {
    initialIssue: { ...link.key, url: link.url, displayKey: link.displayKey, title: link.title },
  };
}

const sidebarViews = Atom.family((scope: string) =>
  Atom.make<PlanaSidebarView>(ROOT_VIEW).pipe(
    Atom.keepAlive,
    Atom.withLabel(`plana:sidebar-view:${scope}`),
  ),
);

/** Per environment and app, so a drilled-in case never carries into another. */
export const planaSidebarView = (environmentId: EnvironmentId, appId: string) =>
  sidebarViews(`${environmentId}:${appId}`);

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

/**
 * One read tool of the property app, through the page target so the server keeps the call inside
 * that app. Re-read when the app reports a change; an error or a missing tool reads as no data.
 */
const appToolResult = Atom.family((key: string) =>
  Atom.make((get) => {
    const [environmentId, pageTool, name, args] = JSON.parse(key) as [
      EnvironmentId,
      string,
      string,
      Readonly<Record<string, unknown>>,
    ];
    get(mcpAppPages.appChanges(environmentId));
    get(pagesConnection(environmentId));
    get(environmentSessionGenerationAtom(connectionAtomRuntime, environmentId));
    return Effect.promise(async (): Promise<unknown> => {
      const result = await runAtomCommand(
        get.registry,
        callTool,
        { environmentId, input: { pageTool, name, arguments: args } },
        { reportFailure: false },
      );
      return result._tag === "Success" && result.value.isError !== true
        ? (result.value.structuredContent ?? null)
        : null;
    });
  }).pipe(Atom.setIdleTTL("5 minutes"), Atom.withLabel(`plana:app-tool:${key}`)),
);

const pageLimits = Atom.family((key: string) =>
  Atom.make(1).pipe(Atom.withLabel(`plana:page-limit:${key}`)),
);

const pagedTool = Atom.family((key: string) =>
  Atom.make((get) => {
    const [environmentId, pageTool, name, args] = JSON.parse(key) as [
      EnvironmentId,
      string,
      string,
      Record<string, unknown>,
    ];
    const limit = get(pageLimits(key));
    let result = get(appToolResult(key));
    const seen = new Set<string>();
    const items: unknown[] = [];
    for (;;) {
      if (result._tag !== "Success") return result;
      const page = result.value;
      if (!page || typeof page !== "object" || !("items" in page) || !Array.isArray(page.items)) {
        return result;
      }
      items.push(...page.items);
      const cursor = "nextCursor" in page ? page.nextCursor : null;
      const more = typeof cursor === "string" && cursor.length > 0 && !seen.has(cursor);
      if (!more || seen.size + 1 >= limit) {
        return AsyncResult.success({ ...page, items, nextCursor: more ? cursor : null });
      }
      seen.add(cursor);
      result = get(
        appToolResult(JSON.stringify([environmentId, pageTool, name, { ...args, cursor }])),
      );
    }
  }).pipe(Atom.withLabel(`plana:pages:${key}`)),
);

export const appTool = (
  environmentId: EnvironmentId,
  pageTool: string,
  name: string,
  args: Readonly<Record<string, unknown>> = {},
) => pagedTool(JSON.stringify([environmentId, pageTool, name, args]));

export function showMoreItems(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  pageTool: string,
  name: string,
  args: Readonly<Record<string, unknown>>,
) {
  registry.update(
    pageLimits(JSON.stringify([environmentId, pageTool, name, args])),
    (count) => count + 1,
  );
}

export async function createBlankProject(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  app: { readonly id: string; readonly showCaseTool: string },
  title: string,
) {
  const result = await runAtomCommand(
    registry,
    callTool,
    {
      environmentId,
      input: { pageTool: app.showCaseTool, name: `${app.id}.cases.create`, arguments: { title } },
    },
    { reportFailure: false },
  );
  if (result._tag !== "Success" || result.value.isError) return null;
  mcpAppPages.applyPagesChanged(registry, environmentId, { app: app.id });
  return decodeProjectCase(result.value.structuredContent)[0] ?? null;
}

/** A fresh presigned URL for one project file, or null when the app cannot sign it. */
export async function presignProjectFile(
  registry: AtomRegistry.AtomRegistry,
  input: {
    readonly environmentId: EnvironmentId;
    readonly pageTool: string;
    readonly name: string;
    readonly desk: string;
    readonly caseKey: string;
    readonly key: string;
  },
): Promise<string | null> {
  const result = await runAtomCommand(
    registry,
    callTool,
    {
      environmentId: input.environmentId,
      input: {
        pageTool: input.pageTool,
        name: input.name,
        arguments: { desk: input.desk, caseKey: input.caseKey, key: input.key },
      },
    },
    { reportFailure: false },
  );
  return result._tag === "Success" && result.value.isError !== true
    ? decodePresignedUrl(result.value.structuredContent ?? null)
    : null;
}
