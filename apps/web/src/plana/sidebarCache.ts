import { type EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { sessionStore } from "../lib/sessionStore";
import { STARTING_LOOK } from "./startingLook";

const cache =
  STARTING_LOOK &&
  sessionStore(
    "plana:sidebar-swr:",
    Schema.Struct({ scope: Schema.String, savedAt: Schema.Number, value: Schema.Unknown }),
  );
const CACHE_TTL_MS = 30 * 60 * 1000;

// Keep only the last catalog and the two root lists. Detail pages stay in memory.
type Slot = "catalog" | "projects" | "properties";
type Key = { slot: Slot; scope: string };
export const catalogKey = (environmentId: EnvironmentId): Key => ({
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

export function readCachedSidebarTool({ slot, scope }: Key): unknown {
  if (!cache) return null;
  const entry = Effect.runSync(
    cache.get(slot).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    ),
  );
  return entry?.scope === scope && Date.now() - entry.savedAt < CACHE_TTL_MS ? entry.value : null;
}

const isCatalog = Schema.is(McpAppPagesState);

export function readCachedSidebarCatalog(environmentId: EnvironmentId) {
  const pages = readCachedSidebarTool(catalogKey(environmentId));
  return isCatalog(pages) && pages._tag === "ready" ? pages : null;
}

export function useCacheSidebarValue(key: Key | undefined, value: unknown) {
  const slot = key?.slot;
  const scope = key?.scope;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persist only committed live results for the next sidebar load
  useEffect(() => {
    if (!cache || !slot || !scope || value == null) return;
    const save = cache.set(slot, { scope, savedAt: Date.now(), value });
    Effect.runSync(
      save.pipe(
        Effect.catchTags({
          KeyValueStoreError: ({ cause }) =>
            cause instanceof DOMException && cause.name === "QuotaExceededError"
              ? Effect.andThen(cache.clear, save)
              : Effect.void,
        }),
        Effect.ignore,
      ),
    );
  }, [slot, scope, value]);
}

export function clearCachedSidebar(): void {
  if (cache) Effect.runSync(Effect.ignore(cache.clear));
}
