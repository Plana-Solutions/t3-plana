import { type EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { STARTING_LOOK } from "./startingLook";

const CACHE_PREFIX = "plana:sidebar-swr:";
const CACHE_TTL_MS = 30 * 60 * 1000;

type Catalog = Extract<McpAppPagesState, { readonly _tag: "ready" }>;

function storage(): Storage | null {
  if (!STARTING_LOOK || typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

// Keep only the last catalog and the two root lists. Detail pages stay in memory.
type Slot = "catalog" | "projects" | "properties";
type Key = { slot: Slot; scope: string };
const catalogKey = (environmentId: EnvironmentId): Key => ({
  slot: "catalog",
  scope: environmentId,
});

export function sidebarCacheKey(
  environmentId: EnvironmentId,
  name: string,
  args: Readonly<Record<string, unknown>>,
): Key {
  return {
    slot: name.endsWith(".page.properties.list") ? "properties" : "projects",
    scope: JSON.stringify([environmentId, name, args]),
  };
}

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ scope: Schema.String, savedAt: Schema.Number, value: Schema.Unknown }),
);
const decodeEntry = Schema.decodeUnknownOption(CacheEntry);
const encodeEntry = Schema.encodeSync(CacheEntry);

export function readCachedSidebarTool({ slot, scope }: Key): unknown {
  try {
    const raw = storage()?.getItem(CACHE_PREFIX + slot);
    if (!raw) return null;
    const entry = Option.getOrNull(decodeEntry(raw));
    return entry?.scope === scope && Date.now() - entry.savedAt < CACHE_TTL_MS ? entry.value : null;
  } catch {
    return null;
  }
}

const isCatalog = Schema.is(McpAppPagesState);

export function readCachedSidebarCatalog(environmentId: EnvironmentId) {
  const pages = readCachedSidebarTool(catalogKey(environmentId));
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
  useCacheSidebarValue(environmentId ? catalogKey(environmentId) : undefined, visible);
}

export function useCacheSidebarValue(key: Key | undefined, value: unknown) {
  const slot = key?.slot;
  const scope = key?.scope;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persist only committed live results for the next sidebar load
  useEffect(() => {
    if (!slot || !scope || value == null) return;
    const store = storage();
    if (!store) return;
    try {
      const raw = encodeEntry({ scope, savedAt: Date.now(), value });
      try {
        store.setItem(CACHE_PREFIX + slot, raw);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "QuotaExceededError")) return;
        clearCachedSidebar();
        store.setItem(CACHE_PREFIX + slot, raw);
      }
    } catch {
      // Storage may be full or disabled.
    }
  }, [slot, scope, value]);
}

export function clearCachedSidebar(): void {
  const store = storage();
  if (!store) return;
  try {
    for (let i = store.length - 1; i >= 0; i--) {
      const key = store.key(i);
      if (key?.startsWith(CACHE_PREFIX)) store.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}
