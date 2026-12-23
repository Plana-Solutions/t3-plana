import { type EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { STARTING_LOOK } from "./startingLook";

const CACHE_PREFIX = "plana:sidebar-swr:";
const CACHE_TTL_MS = 30 * 60 * 1000;

type Catalog = Extract<McpAppPagesState, { readonly _tag: "ready" }>;

function storage(): Storage | null {
  if (!STARTING_LOOK || typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  }
}

function prefix(environmentId: EnvironmentId) {
  return `${CACHE_PREFIX}v2:${JSON.stringify(environmentId)}:`;
}

export function sidebarCacheKey(
  environmentId: EnvironmentId,
  name: string,
  args: Readonly<Record<string, unknown>>,
) {
  return prefix(environmentId) + JSON.stringify([name, args]);
}

export function readCachedSidebarTool(key: string): unknown {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw) as { savedAt?: unknown; value?: unknown } | null;
    if (typeof entry?.savedAt !== "number" || Date.now() - entry.savedAt >= CACHE_TTL_MS) {
      return null;
    }
    return entry.value;
  } catch {
    return null;
  }
}

const isCatalog = Schema.is(McpAppPagesState);

export function readCachedSidebarCatalog(environmentId: EnvironmentId) {
  const pages = readCachedSidebarTool(prefix(environmentId) + "catalog");
  return isCatalog(pages) && pages._tag === "ready" ? pages : null;
}

export function useCacheSidebarCatalog(
  environmentId?: EnvironmentId,
  pages?: Catalog,
  hidden?: readonly string[],
) {
  // Before settings hydrate, the cached catalog is the only source of sidebar visibility.
  const visible =
    pages && hidden?.length
      ? { ...pages, apps: pages.apps.filter((app) => !hidden.includes(app.id)) }
      : pages;
  useCacheSidebarValue(environmentId && prefix(environmentId) + "catalog", visible);
}

export function useCacheSidebarValue(key: string | undefined, value: unknown) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persist only committed live results for the next sidebar load
  useEffect(() => {
    if (!key || value == null) return;
    const store = storage();
    if (!store) return;
    try {
      const raw = JSON.stringify({ savedAt: Date.now(), value });
      try {
        store.setItem(key, raw);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "QuotaExceededError")) return;
        clearCachedSidebar();
        store.setItem(key, raw);
      }
    } catch {
      // Storage may be full or disabled.
    }
  }, [key, value]);
}

export function clearCachedSidebar(environmentId?: EnvironmentId): void {
  const store = storage();
  if (!store) return;
  const match = environmentId === undefined ? CACHE_PREFIX : prefix(environmentId);
  try {
    for (let i = store.length - 1; i >= 0; i--) {
      const key = store.key(i);
      if (key?.startsWith(match)) store.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}
