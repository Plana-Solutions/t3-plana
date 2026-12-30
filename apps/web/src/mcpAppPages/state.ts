import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { currentSession, requestInSession, type RpcSession } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  environmentConnectionAtom,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type EnvironmentId,
  type McpAppOpenPageInput,
  type McpAppPageOpened,
  type McpAppPagesChangedEvent,
  type McpAppPagesApp,
  type ServerSettings,
} from "@t3tools/contracts";
import { pageAppId, readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { serverEnvironment } from "../state/server";
import { nextFramePool, poolKey, type PooledPageFrame } from "./framePool";

interface McpAppPageOpenDescriptor {
  readonly inline?: boolean;
  readonly environmentId: EnvironmentId;
  readonly connection: string;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly refreshGeneration: number;
}

export type McpAppPageOpenOutcome =
  | { readonly _tag: "Ready"; readonly frame: Omit<PooledPageFrame, "lastUsed"> }
  | { readonly _tag: "Failed"; readonly message: string };

const PREFETCH_TTL_MS = 10_000;
const PREFETCH_MAX_ENTRIES = 8;
const PREFETCH_MAX_RUNNING = 2;

function descriptorKey(descriptor: McpAppPageOpenDescriptor): string {
  return JSON.stringify([
    descriptor.environmentId,
    descriptor.connection,
    descriptor.pageTool,
    descriptor.rowId,
    descriptor.refreshGeneration,
    descriptor.arguments,
  ]);
}

export const mcpAppPagesConnectionKey = (settings: ServerSettings) =>
  JSON.stringify([
    settings.mcpAppPages.server,
    settings.mcpServers[settings.mcpAppPages.server] ?? null,
  ]);

export function createMcpAppPagesAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  settingsValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>,
  options: {
    readonly executeOpenPage?: (
      registry: AtomRegistry.AtomRegistry,
      input: {
        readonly environmentId: EnvironmentId;
        readonly input: McpAppOpenPageInput;
      },
    ) => Promise<AsyncResult.AsyncResult<McpAppPageOpened, unknown>>;
  } = {},
) {
  const appChanges = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:mcp-apps:app-changes:${environmentId}`),
    ),
  );
  const catalogChanges = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:mcp-apps:catalog-changes:${environmentId}`)),
  );
  const scopedChanges = Atom.family((_key: string) => Atom.make(0));
  const changesFor = (environmentId: EnvironmentId, app?: string) =>
    scopedChanges(JSON.stringify([environmentId, app]));
  const pageSettings = (settings: ServerSettings | null) =>
    settings && [mcpAppPagesConnectionKey(settings), settings.mcpAppPages.hidden];
  const pagesConfig = (environmentId: EnvironmentId, rowApps?: ReadonlyArray<string>) => {
    return Atom.make((get) => {
      const settingsKey = pageSettings(get(settingsValueAtom(environmentId)));
      const catalogChange = get(catalogChanges(environmentId));
      const changes =
        rowApps === undefined
          ? get(appChanges(environmentId))
          : [
              get(changesFor(environmentId)),
              ...rowApps.map((app) => get(changesFor(environmentId, app))),
            ];
      return JSON.stringify([settingsKey, catalogChange, changes]);
    }).pipe(Atom.withLabel(`environment-data:mcp-apps:pages-config:${environmentId}`));
  };
  const pages = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:mcp-apps:pages",
    tag: WS_METHODS.mcpAppsListPages,
    refreshTrigger: ({ environmentId, input }) => pagesConfig(environmentId, input.rowApps),
  });

  type RowTarget = {
    readonly environmentId: EnvironmentId;
    readonly rowApps: ReadonlyArray<string>;
  };
  const rowScope = Atom.family(({ environmentId }: RowTarget) =>
    Atom.map(
      Atom.make((get) => JSON.stringify(pageSettings(get(settingsValueAtom(environmentId))))),
      () => Symbol(),
    ),
  );
  const rowVersions = Atom.family((input: RowTarget) =>
    Atom.make((get) => ({
      scope: get(rowScope(input)),
      catalog: get(catalogChanges(input.environmentId)),
      global: get(changesFor(input.environmentId)),
      versions: input.rowApps.map((app) => get(changesFor(input.environmentId, app))),
    })),
  );
  type RowSnapshot = {
    readonly revision: Atom.Type<ReturnType<typeof rowVersions>>;
    readonly session: WeakRef<RpcSession>;
    readonly server: string;
    readonly rows: ReadonlyMap<string, McpAppPagesApp["rows"]>;
  };
  const batchedRows = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:mcp-apps:sidebar-rows",
    execute: Effect.fn("McpAppPages.sidebarRows")(function* (
      input: RowTarget,
      _emit: unknown,
      previous: Option.Option<RowSnapshot | null>,
    ) {
      const registry = yield* AtomRegistry.AtomRegistry;
      const { rowApps } = input;
      const revision = registry.get(rowVersions(input));
      // On reconnect the query can run before a derived session counter updates.
      const session = yield* currentSession();
      const last = Option.getOrNull(previous);
      // Only a completed read acknowledges edits. If B interrupts A, the next batch needs both.
      const changed =
        last?.revision.scope === revision.scope &&
        last.session.deref() === session &&
        last.revision.catalog === revision.catalog &&
        last.revision.global === revision.global
          ? rowApps.filter((_, i) => revision.versions[i] !== last.revision.versions[i])
          : [];
      const result = yield* requestInSession(session, WS_METHODS.mcpAppsListPages, {
        rowApps: changed.length ? changed : rowApps,
      });
      if (result._tag !== "ready") return null;
      const rows = new Map(result.apps.map((app) => [app.id, app.rows]));
      if (changed.length && last?.server === result.server) {
        for (const id of result.rowApps ?? []) {
          const previousRows = last.rows.get(id);
          if (previousRows && rows.has(id)) rows.set(id, previousRows);
        }
      }
      return { revision, session: new WeakRef(session), server: result.server, rows };
    }),
    refreshTrigger: ({ input }: { readonly input: RowTarget }) => rowVersions(input),
  });
  const lastRowSession = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      // Keep cached rows readable during backoff, only until a replacement connects.
      return connection && Option.isSome(connection[1])
        ? connection[1].value
        : Option.getOrNull(get.self<RpcSession | null>());
    }),
  );
  const sidebarRows = (get: Atom.AtomContext, input: RowTarget, server: string) => {
    const { environmentId, rowApps } = input;
    if (rowApps.length === 1) {
      const response = get(pages({ environmentId, input: { rowApps } }));
      if (AsyncResult.isInitial(response)) return undefined;
      const result = AsyncResult.getOrElse(response, () => null);
      return result?._tag === "ready" && result.server === server
        ? new Map(result.apps.map((app) => [app.id, app.rows]))
        : null;
    }
    const scope = get(rowScope(input));
    const session = get(lastRowSession(environmentId));
    const response = get(batchedRows({ environmentId, input }));
    if (AsyncResult.isInitial(response)) return undefined;
    const result = AsyncResult.getOrElse(response, () => null);
    return result?.revision.scope === scope &&
      result.session.deref() === session &&
      result.server === server
      ? result.rows
      : null;
  };
  const openPage = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:mcp-apps:open-page",
    tag: WS_METHODS.mcpAppsOpenPage,
  });
  const pageVisited = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:mcp-apps:page-visited",
    tag: WS_METHODS.mcpAppsPageVisited,
  });
  const framePool = Atom.make<ReadonlyArray<PooledPageFrame>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:frame-pool"),
  );
  const invoke: NonNullable<typeof options.executeOpenPage> =
    options.executeOpenPage ??
    ((registry, input) => runAtomCommand(registry, openPage, input, { reportFailure: false }));
  // Speculative reads must never replace a visible frame or claim ownership of an open.
  const running = new Set<string>();
  const previews = new Map<
    string,
    {
      readonly descriptor: McpAppPageOpenDescriptor;
      readonly result: Promise<{
        readonly res: Awaited<ReturnType<typeof invoke>>;
        readonly documentId: string | undefined;
      } | null>;
      readonly expires: number;
    }
  >();
  const clearPreviews = (environmentId: EnvironmentId, app?: string) => {
    for (const [key, entry] of previews) {
      if (
        entry.descriptor.environmentId === environmentId &&
        (app === undefined || pageAppId(entry.descriptor.pageTool) === app)
      ) {
        previews.delete(key);
      }
    }
  };
  const invalidateRows = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    app?: string,
  ) => {
    clearPreviews(environmentId, app);
    registry.update(appChanges(environmentId), (count) => count + 1);
    registry.update(changesFor(environmentId, app), (count) => count + 1);
  };
  const schedulePrefetch = (
    registry: AtomRegistry.AtomRegistry,
    descriptor: McpAppPageOpenDescriptor,
  ) => {
    const key = descriptorKey(descriptor);
    if (running.size >= PREFETCH_MAX_RUNNING || running.has(key)) return;
    const now = performance.now();
    for (const [k, entry] of previews) {
      if (entry.expires <= now) previews.delete(k);
    }
    if (previews.has(key)) return;
    if (previews.size >= PREFETCH_MAX_ENTRIES) {
      const oldest = previews.keys().next().value;
      if (oldest !== undefined) previews.delete(oldest);
    }
    running.add(key);
    const keyForPool = poolKey(descriptor);
    const pooled = registry.get(framePool).some((entry) => poolKey(entry) === keyForPool);
    const documentId = pooled ? undefined : randomUUID();
    previews.set(key, {
      descriptor,
      expires: now + PREFETCH_TTL_MS,
      result: invoke(registry, {
        environmentId: descriptor.environmentId,
        input: {
          pageTool: descriptor.pageTool,
          arguments: descriptor.arguments,
          reuseCatalog: "fresh-read-only",
          ...(documentId === undefined ? {} : { documentId }),
        },
      })
        .then((res) => ({ res, documentId }))
        .catch(() => null)
        .finally(() => running.delete(key)),
    });
  };
  const refreshGeneration = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel(`mcp-app-pages:refresh-generation:${key}`)),
  );
  // Different records share a frame and can open within the same refresh generation.
  const latestOpen = Atom.family((_key: string) =>
    Atom.make<symbol | null>(null).pipe(Atom.keepAlive),
  );
  const activePoolKeyAtom = Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:active-pool-key"),
  );
  const stalePages = Atom.make<ReadonlyArray<string>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:stale-pages"),
  );

  const clearStale = (registry: AtomRegistry.AtomRegistry, key: string) =>
    registry.update(stalePages, (c) => (c.includes(key) ? c.filter((k) => k !== key) : c));

  const refreshInPlace = (registry: AtomRegistry.AtomRegistry, key: string) => {
    clearStale(registry, key);
    registry.update(refreshGeneration(key), (c) => c + 1);
  };

  const applyPagesChanged = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    event: McpAppPagesChangedEvent,
    refreshActive = true,
  ) => {
    if (event.catalog === true) {
      clearPreviews(environmentId);
      registry.update(catalogChanges(environmentId), (c) => c + 1);
      return;
    }
    invalidateRows(registry, environmentId, event.app);
    const activeKey = registry.get(activePoolKeyAtom);
    const stale = new Set<string>();
    for (const entry of registry.get(framePool)) {
      if (entry.environmentId !== environmentId) continue;
      if (event.app !== undefined && pageAppId(entry.pageTool) !== event.app) continue;
      const key = poolKey(entry);
      if (key !== activeKey) stale.add(key);
      else if (refreshActive) refreshInPlace(registry, key);
    }
    if (stale.size) registry.update(stalePages, (c) => [...new Set([...c, ...stale])]);
  };

  const activePageTracker = Atom.family((key: string) =>
    Atom.make((get) => {
      if (!key) return null;
      get.registry.set(activePoolKeyAtom, key);
      if (get.registry.get(stalePages).includes(key)) refreshInPlace(get.registry, key);
      get.addFinalizer(() => {
        try {
          if (get.registry.get(activePoolKeyAtom) === key) {
            get.registry.set(activePoolKeyAtom, null);
          }
        } catch {
          // Registry is already being disposed.
        }
      });
      return key;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mcp-app-pages:active-tracker:${key}`)),
  );

  const pagesChangedStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:mcp-apps:pages-changed",
    tag: WS_METHODS.mcpAppsPagesChanged,
  });

  const pagesChangedListener = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      let lastEvent: McpAppPagesChangedEvent | undefined;
      get.subscribe(
        pagesChangedStream({ environmentId, input: {} }),
        (result) => {
          if (result._tag !== "Success" || result.value === lastEvent) return;
          lastEvent = result.value;
          applyPagesChanged(get.registry, environmentId, result.value);
        },
        { immediate: true },
      );
      return null;
    }).pipe(Atom.withLabel(`environment-data:mcp-apps:pages-changed-listener:${environmentId}`)),
  );

  // Keep pending opens alive across navigation so coming back reuses the same tool call.
  const openedPage = Atom.family((descriptor: McpAppPageOpenDescriptor) =>
    Atom.make((get) =>
      Effect.promise(async (): Promise<McpAppPageOpenOutcome> => {
        const keyForPool = poolKey(descriptor);
        const owner = latestOpen(keyForPool);
        const request = Symbol();
        // Inline reads must not claim or replace the route's frame, even for the same tool.
        if (!descriptor.inline) get.registry.set(owner, request);
        const pooled =
          !descriptor.inline &&
          get.registry.get(framePool).some((entry) => poolKey(entry) === keyForPool);
        const pKey = descriptorKey(descriptor);
        const pending = descriptor.inline ? undefined : previews.get(pKey);
        if (pending) previews.delete(pKey);
        const cachedEntry =
          pending &&
          pending.expires > performance.now() &&
          Equal.equals(pending.descriptor, descriptor)
            ? await pending.result
            : null;
        const cached = cachedEntry?.res ?? null;
        const freshDocumentId = pooled ? undefined : randomUUID();
        const usedCached = cached?._tag === "Success" && !cached.value.toolCall.result?.isError;
        const documentId = usedCached ? cachedEntry?.documentId : freshDocumentId;
        const result = usedCached
          ? cached
          : await invoke(get.registry, {
              environmentId: descriptor.environmentId,
              input: {
                pageTool: descriptor.pageTool,
                arguments: descriptor.arguments,
                // Inline pages are visible opens. Omit the catalog hint for fresh discovery
                // on hosts that only accept a boolean. Hover prefetch stays read-only.
                ...(!descriptor.inline && (pooled || descriptor.refreshGeneration === 0)
                  ? { reuseCatalog: true }
                  : {}),
                ...(freshDocumentId === undefined ? {} : { documentId: freshDocumentId }),
              },
            });
        if (result._tag !== "Success") {
          const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
          return {
            _tag: "Failed",
            message:
              error instanceof Error
                ? error.message
                : error === null
                  ? m(msg("Could not open app page."))
                  : String(error),
          };
        }
        const document = readMcpAppReference(result.value.document);
        if (!document) {
          return {
            _tag: "Failed",
            message: m(msg("The server answered without an app document.")),
          };
        }
        const frame: Omit<PooledPageFrame, "lastUsed"> = {
          environmentId: descriptor.environmentId,
          connection: descriptor.connection,
          pageTool: descriptor.pageTool,
          rowId: descriptor.rowId,
          document,
          ...(documentId !== undefined && result.value.documentAsset !== undefined
            ? { documentId, documentAsset: result.value.documentAsset }
            : {}),
          toolCall: result.value.toolCall,
          refreshGeneration: descriptor.refreshGeneration,
        };
        if (
          !descriptor.inline &&
          get.registry.get(owner) === request &&
          descriptor.refreshGeneration === get.registry.get(refreshGeneration(keyForPool))
        ) {
          clearStale(get.registry, keyForPool);
          get.registry.update(framePool, (current) =>
            nextFramePool(current, frame, new Set(current.map(poolKey))),
          );
        }
        return { _tag: "Ready", frame };
      }),
    ).pipe(
      Atom.setIdleTTL("5 minutes"),
      Atom.withLabel(`mcp-app-pages:opened-page:${descriptor.pageTool}`),
    ),
  );

  const idleOpenResultAtom = Atom.make(AsyncResult.initial<McpAppPageOpenOutcome, never>()).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:opened-page:idle"),
  );

  const prefetchPage = (
    registry: AtomRegistry.AtomRegistry,
    input: {
      readonly environmentId: EnvironmentId;
      readonly pageTool: string;
      readonly rowId?: string | null;
      readonly arguments?: Readonly<Record<string, unknown>>;
    },
  ) => {
    const settings = registry.get(settingsValueAtom(input.environmentId));
    const pool = registry.get(framePool);
    const connection =
      settings !== null
        ? mcpAppPagesConnectionKey(settings)
        : pool.find(
            (entry) =>
              entry.environmentId === input.environmentId && entry.pageTool === input.pageTool,
          )?.connection;
    if (!connection) return;
    const rowId = input.rowId ?? null;
    const args = input.arguments ?? {};
    const key = poolKey({
      environmentId: input.environmentId,
      connection,
      pageTool: input.pageTool,
    });
    if (registry.get(stalePages).includes(key)) return;
    const gen = registry.get(refreshGeneration(key));
    const existing = pool.find((entry) => poolKey(entry) === key);
    if (
      existing &&
      existing.rowId === rowId &&
      (existing.refreshGeneration ?? 0) === gen &&
      Equal.equals(existing.toolCall.arguments ?? {}, args)
    ) {
      return;
    }
    const descriptor: McpAppPageOpenDescriptor = {
      environmentId: input.environmentId,
      connection,
      pageTool: input.pageTool,
      rowId,
      arguments: args,
      refreshGeneration: gen,
    };
    schedulePrefetch(registry, descriptor);
  };

  const reopen = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    key: string | null,
  ) => {
    invalidateRows(registry, environmentId);
    if (key === null) return;
    refreshInPlace(registry, key);
    registry.update(framePool, (c) => c.filter((entry) => poolKey(entry) !== key));
  };

  return {
    pages,
    sidebarRows,
    invalidateRows,
    catalogChanges,
    changesFor,
    appChanges,
    framePool,
    refreshGeneration,
    stalePages,
    activePageTracker,
    pagesChangedListener,
    applyPagesChanged,
    openedPage,
    prefetchPage,
    pageVisited,
    idleOpenResultAtom,
    reopen,
  };
}

export const mcpAppPages = createMcpAppPagesAtoms(
  connectionAtomRuntime,
  serverEnvironment.settingsValueAtom,
);
