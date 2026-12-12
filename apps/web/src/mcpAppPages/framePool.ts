import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import { pageAppId, type McpAppReference } from "@t3tools/shared/mcpApp";

import type { McpAppToolCall } from "../components/chat/McpAppFrame";

const MCP_APP_FRAME_POOL_LIMIT = 6;

export interface PooledPageFrame {
  readonly environmentId: EnvironmentId;
  readonly connection: string;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly document: McpAppReference;
  readonly toolCall: McpAppToolCall;
  readonly refreshGeneration?: number;
  readonly lastUsed: number;
}

export type PageFrameKey = Pick<PooledPageFrame, "environmentId" | "connection" | "pageTool">;

export const poolKey = (e: PageFrameKey) =>
  JSON.stringify([e.environmentId, e.connection, e.pageTool]);
export const frameKey = (e: PooledPageFrame) => `${poolKey(e)}:${e.document.attachmentId}`;

export function keepAliveKeys({
  environmentId,
  connection,
  state,
  hidden,
  pool,
}: {
  readonly environmentId: EnvironmentId;
  readonly connection: string | null;
  readonly state: McpAppPagesState | null;
  readonly hidden: ReadonlyArray<string>;
  readonly pool: ReadonlyArray<PooledPageFrame>;
}): ReadonlySet<string> {
  if (connection === null || state?._tag === "off" || state?._tag === "denied") return new Set();
  if (state?._tag !== "ready") {
    return new Set(
      pool
        .filter(
          (e) =>
            e.environmentId === environmentId &&
            e.connection === connection &&
            !hidden.includes(pageAppId(e.pageTool)),
        )
        .map(poolKey),
    );
  }
  return new Set(
    state.apps
      .filter((app) => !hidden.includes(app.id))
      .flatMap((app) =>
        app.pages.map((p) => poolKey({ environmentId, connection, pageTool: p.pageTool })),
      ),
  );
}

export function nextFramePool(
  pool: ReadonlyArray<PooledPageFrame>,
  active: Omit<PooledPageFrame, "lastUsed"> | undefined,
  keep: ReadonlySet<string>,
  limit = MCP_APP_FRAME_POOL_LIMIT,
): ReadonlyArray<PooledPageFrame> {
  const activeKey = active ? poolKey(active) : undefined;
  const tick = Math.max(0, ...pool.map((e) => e.lastUsed)) + 1;
  let next = pool.filter((e) => keep.has(poolKey(e)) || poolKey(e) === activeKey);
  if (active) {
    const existing = next.find((e) => poolKey(e) === activeKey);
    if (!existing) {
      next = [...next, { ...active, lastUsed: tick }];
    } else if (
      existing.lastUsed !== tick - 1 ||
      existing.document !== active.document ||
      existing.toolCall !== active.toolCall ||
      existing.rowId !== active.rowId ||
      existing.refreshGeneration !== active.refreshGeneration
    ) {
      const lastUsed = existing.lastUsed === tick - 1 ? existing.lastUsed : tick;
      next = next.map((e) => (e === existing ? { ...active, lastUsed } : e));
    }
  }
  while (next.length > limit) {
    const evict = next
      .filter((e) => poolKey(e) !== activeKey)
      .reduce((oldest, e) => (e.lastUsed < oldest.lastUsed ? e : oldest));
    next = next.filter((e) => e !== evict);
  }
  return next.length === pool.length && next.every((e, i) => e === pool[i]) ? pool : next;
}
