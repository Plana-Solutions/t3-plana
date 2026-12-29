import { type EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { STARTING_LOOK } from "./startingLook";

const CACHE_PREFIX = "plana:sidebar-swr:";
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 24;

type Catalog = Extract<McpAppPagesState, { readonly _tag: "ready" }>;

function storage(): Storage | null {
  if (!STARTING_LOOK || typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function parseCachedEntry(raw: string) {
  try {
    return JSON.parse(raw) as { savedAt?: unknown; value?: unknown } | null;
  } catch {
    return null;
  }
}

function cachedTimestamp(raw: string | null): unknown {
  if (!raw) return;
  // Our writer puts savedAt first so pruning can skip decoding every cached tool result.
  const timestamp = /^\{"savedAt":(\d{1,16}),"value":/.exec(raw);
  return timestamp ? Number(timestamp[1]) : parseCachedEntry(raw)?.savedAt;
}

function pruneSidebarStorage(store: Storage, now: number) {
  const entries: Array<{ readonly key: string; readonly savedAt: number }> = [];
  for (let i = store.length - 1; i >= 0; i--) {
    const key = store.key(i);
    if (!key?.startsWith(CACHE_PREFIX)) continue;
    try {
      const savedAt = cachedTimestamp(store.getItem(key));
      if (typeof savedAt !== "number" || now - savedAt >= CACHE_TTL_MS) {
        store.removeItem(key);
      } else {
        entries.push({ key, savedAt });
      }
    } catch {
      store.removeItem(key);
    }
  }
  if (entries.length <= CACHE_MAX_ENTRIES) return;
  const priority = (key: string) => (key.includes('.cases.get"') ? 0 : 1);
  entries.sort((a, b) => priority(a.key) - priority(b.key) || a.savedAt - b.savedAt);
  for (const entry of entries.slice(0, entries.length - CACHE_MAX_ENTRIES)) {
    store.removeItem(entry.key);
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
    const entry = parseCachedEntry(raw);
    if (typeof entry?.savedAt !== "number" || Date.now() - entry.savedAt >= CACHE_TTL_MS) {
      store.removeItem(key);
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

export function writeSidebarCacheValue(store: Storage, key: string, value: unknown, now: number) {
  const raw = JSON.stringify({ savedAt: now, value });
  try {
    store.setItem(key, raw);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "QuotaExceededError")) return;
    clearSidebarEntries(store, CACHE_PREFIX);
    store.setItem(key, raw);
  }
  pruneSidebarStorage(store, now);
}

export function useCacheSidebarValue(key: string | undefined, value: unknown) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persist only committed live results for the next sidebar load
  useEffect(() => {
    if (!key || value == null) return;
    const store = storage();
    if (!store) return;
    try {
      writeSidebarCacheValue(store, key, value, Date.now());
    } catch {
      // Storage may be full or disabled.
    }
  }, [key, value]);
}

export function clearCachedSidebar(environmentId?: EnvironmentId): void {
  const store = storage();
  if (!store) return;
  clearSidebarEntries(store, environmentId === undefined ? CACHE_PREFIX : prefix(environmentId));
}

function clearSidebarEntries(store: Storage, match: string) {
  try {
    for (let i = store.length - 1; i >= 0; i--) {
      const key = store.key(i);
      if (key?.startsWith(match)) store.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}
