import { type EnvironmentId, type McpAppPagesState } from "@t3tools/contracts";
import { pageAppId, type McpAppReference } from "@t3tools/shared/mcpApp";
import * as Equal from "effect/Equal";

import type { McpAppToolCall } from "../components/chat/McpAppFrame";

const MCP_APP_FRAME_POOL_LIMIT = 6;

export interface PooledPageDocumentAsset {
  readonly relativeUrl: string;
  readonly expiresAt: number;
  readonly mcpAppDocumentProof: string;
}

export interface PooledPageFrame {
  readonly environmentId: EnvironmentId;
  readonly connection: string;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly document: McpAppReference;
  readonly documentId?: string | undefined;
  readonly documentAsset?: PooledPageDocumentAsset | undefined;
  readonly toolCall: McpAppToolCall;
  readonly refreshGeneration: number;
  readonly lastUsed: number;
}

export type PageFrameKey = Pick<PooledPageFrame, "environmentId" | "connection" | "pageTool">;

export const poolKey = (e: PageFrameKey) =>
  JSON.stringify([e.environmentId, e.connection, e.pageTool]);
export const frameKey = (e: PooledPageFrame) => `${poolKey(e)}:${e.document.attachmentId}`;

export function matchesRecord(
  frame: PooledPageFrame,
  rowId: string | null,
  args: Readonly<Record<string, unknown>> | null | undefined,
) {
  return (
    frame.rowId === rowId &&
    (args === undefined || Equal.equals(frame.toolCall.arguments ?? {}, args))
  );
}

export function findPage(state: McpAppPagesState | null, pageTool: string) {
  if (state?._tag !== "ready") return;
  const id = pageAppId(pageTool);
  const app = state.apps.find((entry) => entry.id === id);
  const page = app?.pages.find((entry) => entry.pageTool === pageTool);
  return app && page ? { app, page } : undefined;
}

// Check the handful of pooled frames instead of serializing a key for every advertised page.
export const keepFrame =
  (
    environmentId: EnvironmentId,
    connection: string | null,
    state: McpAppPagesState | null,
    hidden: ReadonlyArray<string>,
  ) =>
  (frame: PooledPageFrame) =>
    frame.environmentId === environmentId &&
    frame.connection === connection &&
    !hidden.includes(pageAppId(frame.pageTool)) &&
    (state === null ||
      state._tag === "unreachable" ||
      findPage(state, frame.pageTool) !== undefined);

export function nextFramePool(
  pool: ReadonlyArray<PooledPageFrame>,
  active: Omit<PooledPageFrame, "lastUsed"> | undefined,
  keep: (entry: PooledPageFrame) => boolean = () => true,
  limit = MCP_APP_FRAME_POOL_LIMIT,
): ReadonlyArray<PooledPageFrame> {
  const next = pool.filter(keep);
  if (active) {
    // Reordering live iframes reloads their documents. Update the slot in place.
    const key = poolKey(active);
    const index = next.findIndex((entry) => poolKey(entry) === key);
    const latest = Math.max(0, ...pool.map((entry) => entry.lastUsed));
    const existing = next[index];
    if (active !== existing || existing.lastUsed !== latest) {
      // A refresh of the same document carries no new URL, so the mounted frame keeps its own.
      const signed =
        existing !== undefined &&
        active.documentAsset === undefined &&
        existing.document.attachmentId === active.document.attachmentId
          ? { documentId: existing.documentId, documentAsset: existing.documentAsset }
          : {};
      next[index < 0 ? next.length : index] = { ...active, ...signed, lastUsed: latest + 1 };
    }
  }
  while (next.length > limit) {
    const oldest = next.reduce((a, b) => (a.lastUsed < b.lastUsed ? a : b));
    next.splice(next.indexOf(oldest), 1);
  }
  return next.length === pool.length && next.every((e, i) => e === pool[i]) ? pool : next;
}
