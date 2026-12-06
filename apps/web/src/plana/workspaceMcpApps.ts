import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  WorkspaceMcpAppPage,
  WorkspaceMcpAppSidebarItem,
  WorkspaceMcpAppsPayload,
  WorkspaceMcpAppsStatus,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  workspaceMcpEndpointAtom,
  workspaceMcpEnvironment,
  workspaceMcpEnvironmentIdAtom,
} from "./workspaceMcpEnvironment";

export type { WorkspaceMcpAppPage, WorkspaceMcpAppSidebarItem, WorkspaceMcpAppsStatus };

export interface WorkspaceMcpActiveItem {
  readonly appSlug: string;
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly uri: string;
}

export interface WorkspaceMcpAppsState {
  /** The `workspaceMcp.url` setting these pages were discovered for. */
  readonly endpoint: string;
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
  loading: false,
  loaded: true,
  eventsConnected: false,
  pages: [],
  sidebarItemsBySlug: {},
  status: null,
  activeItem: null,
  error: null,
};

interface ManualRefreshState {
  readonly endpoint: string;
  readonly payload: WorkspaceMcpAppsPayload | null;
  readonly error: string | null;
}

const activeItemAtom = Atom.make<WorkspaceMcpActiveItem | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-workspace-mcp-active-item"),
);

const manualRefreshAtom = Atom.make<ManualRefreshState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-workspace-mcp-manual-refresh"),
);

const refreshingAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-workspace-mcp-refreshing"),
);

function syncActiveItem(
  activeItem: WorkspaceMcpActiveItem | null,
  sidebarItemsBySlug: Readonly<Record<string, ReadonlyArray<WorkspaceMcpAppSidebarItem>>>,
): WorkspaceMcpActiveItem | null {
  if (activeItem === null) return null;
  const updated = (sidebarItemsBySlug[activeItem.appSlug] ?? []).find(
    (item) => item.id === activeItem.id,
  );
  if (!updated) return activeItem;
  return {
    appSlug: activeItem.appSlug,
    id: updated.id,
    label: updated.label,
    ...(updated.subtitle ? { subtitle: updated.subtitle } : {}),
    ...(updated.badge ? { badge: updated.badge } : {}),
    uri: updated.uri,
  };
}

function errorMessageFromCause(
  cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"],
): string {
  const err = squashAtomCommandFailure({ cause });
  return err instanceof Error && err.message.trim() !== ""
    ? err.message
    : m(msg("Failed to load workspace MCP apps."));
}

const workspaceMcpAppsStateAtom = Atom.make((get): WorkspaceMcpAppsState => {
  const environmentId = get(workspaceMcpEnvironmentIdAtom);
  const endpoint = get(workspaceMcpEndpointAtom);
  if (environmentId === null || endpoint === "") {
    return unconfiguredState;
  }

  const pagesResult = get(workspaceMcpEnvironment.pages({ environmentId, input: {} }));
  const eventsResult = get(workspaceMcpEnvironment.events({ environmentId, input: {} }));
  const manual = get(manualRefreshAtom);
  const refreshing = get(refreshingAtom);
  const activeItem = get(activeItemAtom);

  const queryPayload = AsyncResult.getOrElse(pagesResult, () => null);
  const manualForEndpoint = manual !== null && manual.endpoint === endpoint ? manual : null;
  const manualPayload = manualForEndpoint?.payload ?? null;
  const payload =
    manualPayload !== null &&
    (queryPayload === null ||
      manualPayload.status.lastFetchedAt >= queryPayload.status.lastFetchedAt)
      ? manualPayload
      : queryPayload;

  const sidebarItemsBySlug = payload?.sidebarItemsBySlug ?? {};
  const error =
    manualForEndpoint?.error ??
    (AsyncResult.isFailure(pagesResult) ? errorMessageFromCause(pagesResult.cause) : null);

  return {
    endpoint,
    loading: refreshing || pagesResult.waiting,
    loaded: payload !== null || AsyncResult.isFailure(pagesResult) || manualForEndpoint !== null,
    eventsConnected: AsyncResult.isSuccess(eventsResult),
    pages: payload?.pages ?? [],
    sidebarItemsBySlug,
    status: payload?.status ?? null,
    activeItem: syncActiveItem(activeItem, sidebarItemsBySlug),
    error,
  };
}).pipe(Atom.withLabel("web-workspace-mcp-apps-state"));

let latestFetch = 0;

export async function fetchWorkspaceMcpApps(refresh = false): Promise<void> {
  const environmentId = appAtomRegistry.get(workspaceMcpEnvironmentIdAtom);
  const endpoint = appAtomRegistry.get(workspaceMcpEndpointAtom);
  if (environmentId === null || endpoint === "") return;

  const fetchId = ++latestFetch;
  const isStale = () =>
    fetchId !== latestFetch || appAtomRegistry.get(workspaceMcpEndpointAtom) !== endpoint;

  appAtomRegistry.set(refreshingAtom, true);
  try {
    const result = await runAtomCommand(
      appAtomRegistry,
      workspaceMcpEnvironment.listPages,
      { environmentId, input: { refresh } },
      { reportFailure: false },
    );
    if (isStale()) return;
    if (result._tag === "Success") {
      appAtomRegistry.set(manualRefreshAtom, {
        endpoint,
        payload: result.value,
        error: null,
      });
    } else {
      appAtomRegistry.set(manualRefreshAtom, {
        endpoint,
        payload: appAtomRegistry.get(manualRefreshAtom)?.payload ?? null,
        error: errorMessageFromCause(result.cause),
      });
    }
  } finally {
    if (fetchId === latestFetch) {
      appAtomRegistry.set(refreshingAtom, false);
    }
  }
}

export function setActiveWorkspaceMcpItem(
  appSlug: string,
  item: WorkspaceMcpAppSidebarItem | null,
): void {
  appAtomRegistry.set(
    activeItemAtom,
    item
      ? {
          appSlug,
          id: item.id,
          label: item.label,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
          ...(item.badge ? { badge: item.badge } : {}),
          uri: item.uri,
        }
      : null,
  );
}

export function clearActiveWorkspaceMcpItem(): void {
  appAtomRegistry.set(activeItemAtom, null);
}

export function getWorkspaceMcpAppsSnapshot(): WorkspaceMcpAppsState {
  return appAtomRegistry.get(workspaceMcpAppsStateAtom);
}

export function useWorkspaceMcpAppsState(): WorkspaceMcpAppsState {
  return useAtomValue(workspaceMcpAppsStateAtom);
}
