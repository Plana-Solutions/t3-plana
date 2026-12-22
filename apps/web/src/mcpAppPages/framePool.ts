import {
  ExecutorCaseArguments,
  McpAppProjectRef,
  type EnvironmentId,
  type McpAppPagesState,
  type McpAppPageVisit,
} from "@t3tools/contracts";
import { pageAppId, type McpAppReference } from "@t3tools/shared/mcpApp";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import type { McpAppToolCall } from "../components/chat/McpAppFrame";

const isCase = Schema.is(ExecutorCaseArguments);
const isNestedCase = Schema.is(Schema.Struct({ project: McpAppProjectRef }));

interface PageRoute {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly args?: Readonly<Record<string, unknown>> | null | undefined;
}

// A route can outlive several frame refreshes, and a cached visit can need no tool call at all.
export function createPageVisitTracker() {
  let route: PageRoute | undefined;
  let counted = false;
  return (next: PageRoute | undefined, call?: McpAppToolCall): McpAppPageVisit | undefined => {
    if (!Equal.equals(route, next)) {
      route = next;
      counted = false;
    }
    if (!next || counted || !call?.result || call.result.isError) return;
    counted = true;
    const { pageTool } = next;
    const app = pageAppId(pageTool);
    const args = call.arguments;
    if (pageTool === `${app}.show_case`) {
      if (isNestedCase(args)) {
        const { app, desk, key } = args.project;
        return { _tag: "case", app, desk, key };
      }
      if (isCase(args)) return { _tag: "case", app, desk: args.desk, key: args.key };
    }
    return pageTool.endsWith(".show_files") ? { _tag: "files" } : { _tag: "app" };
  };
}

const MCP_APP_FRAME_POOL_LIMIT = 6;

export interface PooledPageFrame {
  readonly environmentId: EnvironmentId;
  readonly connection: string;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly document: McpAppReference;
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
  args: PageRoute["args"],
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
    if (active !== next[index] || next[index]?.lastUsed !== latest) {
      next[index < 0 ? next.length : index] = { ...active, lastUsed: latest + 1 };
    }
  }
  while (next.length > limit) {
    const oldest = next.reduce((a, b) => (a.lastUsed < b.lastUsed ? a : b));
    next.splice(next.indexOf(oldest), 1);
  }
  return next.length === pool.length && next.every((e, i) => e === pool[i]) ? pool : next;
}
