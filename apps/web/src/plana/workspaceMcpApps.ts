import { useAtomValue } from "@effect/atom-react";
import { useEffect, useSyncExternalStore } from "react";

import { usePrimarySettings } from "../hooks/useSettings";
import { globalEnvironmentIdAtom } from "../state/server";
import { connectedWorkspaceMcpEndpointAtom } from "./workspaceMcpEnvironment";
import { subscribeWorkspaceMcpEvents, workspaceMcpFetch } from "./workspaceMcpHttp";

export interface WorkspaceMcpAppPage {
  readonly slug: string;
  readonly label: string;
  readonly section: string;
  readonly icon: string;
  readonly badge?: string;
  readonly hasSidebarItems?: boolean;
  readonly uri: string;
  readonly mimeType: "text/html;profile=mcp-app";
  /** The UI resource's `_meta.version`; only a versioned UI is cached and kept alive. */
  readonly version?: string;
  readonly uiUrl: string;
}

export interface WorkspaceMcpAppSidebarItem {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly uri: string;
}

export interface WorkspaceMcpActiveItem {
  readonly appSlug: string;
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly uri: string;
}

export interface WorkspaceMcpAppsStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly host: string;
  readonly discoveredSlugs: ReadonlyArray<string>;
  readonly lastFetchedAt: number;
  readonly error?: string;
}

export interface WorkspaceMcpAppsState {
  /** The `workspaceMcp.url` setting these pages were discovered for. */
  readonly endpoint: string;
  /** The environment that serves them: the primary when there is one. */
  readonly environmentId: string | null;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly eventsConnected: boolean;
  readonly pages: ReadonlyArray<WorkspaceMcpAppPage>;
  readonly sidebarItemsBySlug: Readonly<Record<string, ReadonlyArray<WorkspaceMcpAppSidebarItem>>>;
  readonly status: WorkspaceMcpAppsStatus | null;
  readonly activeItem: WorkspaceMcpActiveItem | null;
  readonly error: string | null;
}

const UI_LINK_RE = /^ui:\/\/[^/]+\/([^/]+)(?:\/items\/([^/?#]+)|\/index\.html)?/i;

export function parseWorkspaceMcpUiLink(
  url: string,
): { readonly slug: string; readonly itemId: string | null } | null {
  const match = UI_LINK_RE.exec(url);
  if (!match?.[1]) return null;
  return {
    slug: decodeURIComponent(match[1]),
    itemId: match[2] ? decodeURIComponent(match[2]) : null,
  };
}

const unconfiguredState: WorkspaceMcpAppsState = {
  endpoint: "",
  environmentId: null,
  loading: false,
  loaded: true,
  eventsConnected: false,
  pages: [],
  sidebarItemsBySlug: {},
  status: null,
  activeItem: null,
  error: null,
};

// Shown while the store has not yet followed a changed source, instead of the old source's pages.
const followingState: WorkspaceMcpAppsState = {
  ...unconfiguredState,
  loading: true,
  loaded: false,
};

let state: WorkspaceMcpAppsState = unconfiguredState;

const listeners = new Set<() => void>();
let inFlightFetch: Promise<void> | null = null;
let latestFetch = 0;
let stopEvents: (() => void) | null = null;

function setState(updater: (prev: WorkspaceMcpAppsState) => WorkspaceMcpAppsState) {
  state = updater(state);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getWorkspaceMcpAppsSnapshot(): WorkspaceMcpAppsState {
  return state;
}

function getSnapshot(): WorkspaceMcpAppsState {
  return state;
}

function ensureEventsSubscribed() {
  if (stopEvents !== null || typeof window === "undefined" || typeof EventSource === "undefined") {
    return;
  }
  const stop = subscribeWorkspaceMcpEvents(
    (data) => {
      try {
        const parsed = JSON.parse(data) as { type?: string };
        if (parsed.type === "connected") {
          setState((prev) => (prev.eventsConnected ? prev : { ...prev, eventsConnected: true }));
          // Changes made before this stream connected were never announced to it.
          void fetchWorkspaceMcpApps(true);
        } else if (parsed.type === "resources_changed") {
          void fetchWorkspaceMcpApps(true);
        }
      } catch {
        // Ignore malformed SSE payload.
      }
    },
    (reason) => {
      setState((prev) => (prev.eventsConnected ? { ...prev, eventsConnected: false } : prev));
      // A refused stream has ended; the next configured fetch may open another.
      if (reason === "refused" && stopEvents === stop) stopEvents = null;
    },
  );
  stopEvents = stop;
}

/**
 * Rediscovers when the endpoint setting or the environment serving it changes, so a policy update
 * reaches the sidebar live and one environment's apps never show for another.
 */
export function followWorkspaceMcpSource(environmentId: string | null, endpoint: string): void {
  if (state.endpoint === endpoint && state.environmentId === environmentId) return;
  if (state.environmentId !== environmentId || endpoint === "") {
    // The stream belongs to the environment it was opened on, and only while one is configured.
    stopEvents?.();
    stopEvents = null;
  }
  inFlightFetch = null;
  setState(() =>
    endpoint === ""
      ? { ...unconfiguredState, environmentId }
      : { ...unconfiguredState, endpoint, environmentId, loaded: false },
  );
  if (endpoint !== "") void fetchWorkspaceMcpApps(true);
}

export async function fetchWorkspaceMcpApps(refresh = false): Promise<void> {
  if (inFlightFetch && !refresh) return inFlightFetch;
  const { endpoint, environmentId } = state;
  // Two refreshes can resolve out of order; only the latest one started may land.
  const fetchId = ++latestFetch;
  const isStale = () =>
    fetchId !== latestFetch || state.endpoint !== endpoint || state.environmentId !== environmentId;
  setState((prev) => ({ ...prev, loading: true, error: null }));
  const req = (async () => {
    try {
      const res = await workspaceMcpFetch(
        `/api/workspace-mcp-apps/pages${refresh ? "?refresh=1" : ""}`,
        { cache: "no-store" },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        pages: Array<WorkspaceMcpAppPage>;
        sidebarItemsBySlug: Record<string, Array<WorkspaceMcpAppSidebarItem>>;
        status: WorkspaceMcpAppsStatus;
      };
      if (isStale()) return;
      if (data.status.configured) {
        ensureEventsSubscribed();
      }
      setState((prev) => {
        let nextActiveItem = prev.activeItem;
        if (nextActiveItem) {
          const updated = (data.sidebarItemsBySlug[nextActiveItem.appSlug] ?? []).find(
            (item) => item.id === nextActiveItem!.id,
          );
          if (updated) {
            nextActiveItem = {
              appSlug: nextActiveItem.appSlug,
              id: updated.id,
              label: updated.label,
              ...(updated.subtitle ? { subtitle: updated.subtitle } : {}),
              ...(updated.badge ? { badge: updated.badge } : {}),
              uri: updated.uri,
            };
          }
        }
        return {
          ...prev,
          loading: false,
          loaded: true,
          pages: data.pages,
          sidebarItemsBySlug: data.sidebarItemsBySlug,
          status: data.status,
          activeItem: nextActiveItem,
          error: null,
        };
      });
    } catch (err) {
      if (isStale()) return;
      setState((prev) => ({
        ...prev,
        loading: false,
        loaded: true,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  })().finally(() => {
    if (inFlightFetch === req) inFlightFetch = null;
  });
  inFlightFetch = req;
  return req;
}

export function setActiveWorkspaceMcpItem(
  appSlug: string,
  item: WorkspaceMcpAppSidebarItem | null,
): void {
  setState((prev) => ({
    ...prev,
    activeItem: item
      ? {
          appSlug,
          id: item.id,
          label: item.label,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
          ...(item.badge ? { badge: item.badge } : {}),
          uri: item.uri,
        }
      : null,
  }));
}

export function clearActiveWorkspaceMcpItem(): void {
  setState((prev) => ({ ...prev, activeItem: null }));
}

export function useWorkspaceMcpAppsState(): WorkspaceMcpAppsState {
  const primaryEndpoint = usePrimarySettings((settings) => settings.workspaceMcp.url);
  // Without a primary, as in the hosted app, the connected environment's setting applies.
  const connectedEndpoint = useAtomValue(connectedWorkspaceMcpEndpointAtom);
  const environmentId = useAtomValue(globalEnvironmentIdAtom);
  const endpoint = primaryEndpoint || connectedEndpoint;
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- points the shared module store at the configured endpoint and environment after commit, since publishing during render warns
  useEffect(() => followWorkspaceMcpSource(environmentId, endpoint), [environmentId, endpoint]);
  if (endpoint === "") return unconfiguredState;
  return snap.endpoint === endpoint && snap.environmentId === environmentId ? snap : followingState;
}
