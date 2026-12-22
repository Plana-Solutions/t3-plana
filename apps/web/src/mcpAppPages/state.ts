import { McpAppHostRefusal } from "@t3tools/client-runtime/mcp-apps";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type EnvironmentId,
  type McpAppOpenPageInput,
  type McpAppPageOpened,
  type McpAppRequestError,
  type McpAppPagesChangedEvent,
  type ServerSettings,
} from "@t3tools/contracts";
import { pageAppId, readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { Atom, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { serverEnvironment } from "../state/server";
import {
  matchesRecord,
  nextFramePool,
  poolKey,
  type PageFrameKey,
  type PooledPageFrame,
} from "./framePool";

interface McpAppPageOpenDescriptor extends PageFrameKey {
  readonly rowId: string | null;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly refreshGeneration: number;
}

const PREFETCH_TTL = "10 seconds";
const PREFETCH_MAX_ENTRIES = 8;
const PREFETCH_MAX_RUNNING = 2;

export const mcpAppPagesConnectionKey = (settings: ServerSettings) =>
  JSON.stringify([
    settings.mcpAppPages.server,
    settings.mcpServers[settings.mcpAppPages.server] ?? null,
  ]);

export function createMcpAppPagesAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  settingsValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>,
  executeOpenPage?: (
    registry: AtomRegistry.AtomRegistry,
    request: {
      readonly environmentId: EnvironmentId;
      readonly input: McpAppOpenPageInput;
    },
  ) => Effect.Effect<McpAppPageOpened, McpAppRequestError>,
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
  const invoke = executeOpenPage ?? openPage.run;
  // Speculative reads must never replace a visible frame or claim ownership of an open.
  const previews = Effect.runSync(
    Cache.make({
      capacity: PREFETCH_MAX_ENTRIES,
      timeToLive: PREFETCH_TTL,
      requireServicesAt: "lookup",
      lookup: Effect.fn("McpAppPages.prefetch")(function* (descriptor: McpAppPageOpenDescriptor) {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* invoke(registry, {
          environmentId: descriptor.environmentId,
          input: {
            pageTool: descriptor.pageTool,
            arguments: descriptor.arguments,
            reuseCatalog: "fresh-read-only",
          },
        }).pipe(Effect.orElseSucceed(() => null));
      }),
    }),
  );
  const prefetchSlots = Semaphore.makeUnsafe(PREFETCH_MAX_RUNNING);
  const clearPreviews = (environmentId: EnvironmentId, app?: string) =>
    Effect.runSync(
      Effect.gen(function* () {
        for (const key of yield* Cache.keys(previews)) {
          if (
            key.environmentId === environmentId &&
            (app === undefined || pageAppId(key.pageTool) === app)
          ) {
            yield* Cache.invalidate(previews, key);
          }
        }
      }),
    );
  const invalidateRows = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    app?: string,
  ) => {
    clearPreviews(environmentId, app);
    registry.update(appChanges(environmentId), (count) => count + 1);
    registry.update(changesFor(environmentId, app), (count) => count + 1);
  };
  // Only the visible route opens a page. An event also invalidates pending reads and evicted frames.
  const pageChanges = Atom.family((_scope: readonly [EnvironmentId, string | undefined]) =>
    Atom.make(0).pipe(Atom.keepAlive),
  );
  const reloads = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));
  const refreshGeneration = ({ environmentId, connection, pageTool }: PageFrameKey) =>
    generationFor({ environmentId, connection, pageTool });
  const generationFor = Atom.family((page: PageFrameKey) =>
    Atom.make(
      (get) =>
        get(pageChanges([page.environmentId, undefined])) +
        get(pageChanges([page.environmentId, pageAppId(page.pageTool)])) +
        get(reloads(poolKey(page))),
    ),
  );
  // Different records share a frame and can open within the same refresh generation.
  const latestOpen = Atom.family((_key: string) =>
    Atom.make<symbol | null>(null).pipe(Atom.keepAlive),
  );

  const applyPagesChanged = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    event: McpAppPagesChangedEvent,
  ) => {
    if (event.catalog === true) {
      clearPreviews(environmentId);
      registry.update(catalogChanges(environmentId), (c) => c + 1);
      return;
    }
    invalidateRows(registry, environmentId, event.app);
    registry.update(pageChanges([environmentId, event.app]), (c) => c + 1);
  };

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
      Effect.gen(function* () {
        const { environmentId, connection, pageTool, rowId, arguments: args } = descriptor;
        const page = { environmentId, connection, pageTool };
        const key = poolKey(page);
        const owner = latestOpen(key);
        const request = Symbol();
        get.registry.set(owner, request);
        const pooled = get.registry.get(framePool).some((entry) => poolKey(entry) === key);
        // Consume a hover read once, including one still in flight.
        const preview = yield* Cache.getOption(previews, descriptor);
        if (Option.isSome(preview)) yield* Cache.invalidate(previews, descriptor);
        const cached = Option.getOrNull(preview);
        const result =
          cached && !cached.toolCall.result.isError
            ? cached
            : yield* invoke(get.registry, {
                environmentId,
                input: {
                  pageTool,
                  arguments: args,
                  ...(pooled || get.registry.get(reloads(key)) === 0 ? { reuseCatalog: true } : {}),
                },
              });
        const document = readMcpAppReference(result.document);
        if (!document) {
          return yield* new McpAppHostRefusal({
            message: m(msg("The server answered without an app document.")),
          });
        }
        const frame: Omit<PooledPageFrame, "lastUsed"> = {
          ...page,
          rowId,
          document,
          toolCall: result.toolCall,
          refreshGeneration: descriptor.refreshGeneration,
        };
        if (
          get.registry.get(owner) === request &&
          descriptor.refreshGeneration === get.registry.get(refreshGeneration(page))
        ) {
          get.registry.update(framePool, (current) => nextFramePool(current, frame));
        }
        return frame;
      }),
    ).pipe(
      Atom.setIdleTTL("5 minutes"),
      Atom.withLabel(`mcp-app-pages:opened-page:${descriptor.pageTool}`),
    ),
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
    const page = { environmentId: input.environmentId, connection, pageTool: input.pageTool };
    const key = poolKey(page);
    const generation = registry.get(refreshGeneration(page));
    const existing = pool.find((entry) => poolKey(entry) === key);
    if (
      existing &&
      (existing.refreshGeneration !== generation || matchesRecord(existing, rowId, args))
    ) {
      return;
    }
    const descriptor = { ...page, rowId, arguments: args, refreshGeneration: generation };
    if (Effect.runSync(Cache.has(previews, descriptor))) return;
    Effect.runFork(
      Cache.get(previews, descriptor).pipe(
        prefetchSlots.withPermitsIfAvailable(1),
        Effect.provideService(AtomRegistry.AtomRegistry, registry),
      ),
    );
  };

  const reopen = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    key: string | null,
  ) => {
    invalidateRows(registry, environmentId);
    if (key === null) return;
    registry.update(reloads(key), (c) => c + 1);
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
    pagesChangedListener,
    applyPagesChanged,
    openedPage,
    prefetchPage,
    pageVisited,
    reopen,
  };
}

export const mcpAppPages = createMcpAppPagesAtoms(
  connectionAtomRuntime,
  serverEnvironment.settingsValueAtom,
);
