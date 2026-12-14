import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type EnvironmentId,
  type McpAppOpenPageInput,
  type McpAppPageOpened,
  type McpAppPagesChangedEvent,
  type ServerSettings,
} from "@t3tools/contracts";
import { pageAppId, readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { serverEnvironment } from "../state/server";
import { nextFramePool, poolKey, type PooledPageFrame } from "./framePool";

interface McpAppPageOpenDescriptor {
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
  const invalidateRows = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    app?: string,
  ) => {
    registry.update(appChanges(environmentId), (count) => count + 1);
    registry.update(changesFor(environmentId, app), (count) => count + 1);
  };
  const pagesConfig = (environmentId: EnvironmentId, rowApps?: ReadonlyArray<string>) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      if (settings === null) return null;
      const changes =
        rowApps === undefined
          ? get(appChanges(environmentId))
          : [
              get(changesFor(environmentId)),
              ...rowApps.map((app) => get(changesFor(environmentId, app))),
            ];
      return JSON.stringify([
        mcpAppPagesConnectionKey(settings),
        settings.mcpAppPages.hidden,
        get(catalogChanges(environmentId)),
        changes,
      ]);
    }).pipe(Atom.withLabel(`environment-data:mcp-apps:pages-config:${environmentId}`));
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
  ) => {
    if (event.catalog === true) {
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
      if (key === activeKey) refreshInPlace(registry, key);
      else stale.add(key);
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
        const invoke =
          options.executeOpenPage ??
          ((registry, input) =>
            runAtomCommand(registry, openPage, input, { reportFailure: false }));
        const keyForPool = poolKey(descriptor);
        const owner = latestOpen(keyForPool);
        const request = Symbol();
        get.registry.set(owner, request);
        const pooled = get.registry.get(framePool).some((entry) => poolKey(entry) === keyForPool);
        const result = await invoke(get.registry, {
          environmentId: descriptor.environmentId,
          input: {
            pageTool: descriptor.pageTool,
            arguments: descriptor.arguments,
            ...(pooled || descriptor.refreshGeneration === 0 ? { reuseCatalog: true } : {}),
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
          toolCall: result.value.toolCall,
          refreshGeneration: descriptor.refreshGeneration,
        };
        if (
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
    pages: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:pages",
      tag: WS_METHODS.mcpAppsListPages,
      refreshTrigger: ({ environmentId, input }) => pagesConfig(environmentId, input.rowApps),
    }),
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
    pageVisited,
    idleOpenResultAtom,
    reopen,
  };
}

export const mcpAppPages = createMcpAppPagesAtoms(
  connectionAtomRuntime,
  serverEnvironment.settingsValueAtom,
);
