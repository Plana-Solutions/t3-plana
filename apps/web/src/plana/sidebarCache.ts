import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";

import { STARTING_LOOK } from "./startingLook";

const CACHE_PREFIX = "plana:sidebar-swr:v1:";
const CACHE_TTL_MS = 30 * 60 * 1000;

interface CachedSidebarSnapshot {
  readonly savedAt: number;
  readonly catalog?: Extract<McpAppPagesState, { readonly _tag: "ready" }>;
  readonly tools?: Record<string, unknown>;
}

function storage(): Storage | null {
  if (!STARTING_LOOK || typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function keyFor(environmentId: EnvironmentId): string {
  return `${CACHE_PREFIX}${environmentId}`;
}

function readSnapshot(environmentId: EnvironmentId): CachedSidebarSnapshot | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(keyFor(environmentId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedSidebarSnapshot | null;
    if (
      !parsed ||
      typeof parsed.savedAt !== "number" ||
      Date.now() - parsed.savedAt > CACHE_TTL_MS
    ) {
      store.removeItem(keyFor(environmentId));
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeSnapshot(environmentId: EnvironmentId, snapshot: CachedSidebarSnapshot): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(keyFor(environmentId), JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function readCachedSidebarCatalog(
  environmentId: EnvironmentId,
): Extract<McpAppPagesState, { readonly _tag: "ready" }> | null {
  return readSnapshot(environmentId)?.catalog ?? null;
}

export function writeCachedSidebarCatalog(
  environmentId: EnvironmentId,
  catalog: Extract<McpAppPagesState, { readonly _tag: "ready" }>,
): void {
  const prev = readSnapshot(environmentId);
  writeSnapshot(environmentId, {
    ...prev,
    savedAt: Date.now(),
    catalog,
  });
}

function toolCacheKey(name: string, args: Readonly<Record<string, unknown>>): string {
  return JSON.stringify([name, args]);
}

export function readCachedSidebarTool(
  environmentId: EnvironmentId,
  name: string,
  args: Readonly<Record<string, unknown>>,
): unknown {
  return readSnapshot(environmentId)?.tools?.[toolCacheKey(name, args)] ?? null;
}

export function writeCachedSidebarTool(
  environmentId: EnvironmentId,
  name: string,
  args: Readonly<Record<string, unknown>>,
  value: unknown,
): void {
  if (value === null || value === undefined) return;
  const prev = readSnapshot(environmentId);
  writeSnapshot(environmentId, {
    ...prev,
    savedAt: Date.now(),
    tools: {
      ...prev?.tools,
      [toolCacheKey(name, args)]: value,
    },
  });
}

export function clearCachedSidebar(environmentId?: EnvironmentId): void {
  const store = storage();
  if (!store) return;
  try {
    if (environmentId !== undefined) {
      store.removeItem(keyFor(environmentId));
      return;
    }
    for (let i = store.length - 1; i >= 0; i--) {
      const key = store.key(i);
      if (key?.startsWith(CACHE_PREFIX)) store.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}
