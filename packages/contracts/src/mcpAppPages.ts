import * as Schema from "effect/Schema";

import { McpServerName } from "./agentTools.ts";
import { AssetCreateUrlResult } from "./assets.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { McpAppCallToolResult } from "./mcpApps.ts";

const ToolArguments = Schema.Record(Schema.String, Schema.Unknown);
const McpAppPageTarget = { pageTool: TrimmedNonEmptyString };

export const McpAppPage = Schema.Struct({
  pageTool: TrimmedNonEmptyString,
  title: Schema.String,
  resourceUri: TrimmedNonEmptyString,
  /** Needs no arguments, so the sidebar can open it bare. Others open only from a row or link. */
  sidebar: Schema.Boolean,
  readOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type McpAppPage = typeof McpAppPage.Type;

export const McpAppPageRow = Schema.Struct({
  /** Stable across `list_items` calls. */
  id: TrimmedNonEmptyString,
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  collection: Schema.optionalKey(TrimmedNonEmptyString),
  action: Schema.optionalKey(Schema.Literal("create")),
  /** Always a page tool of the same app; `list_items` names it without the app's slug. */
  pageTool: TrimmedNonEmptyString,
  arguments: ToolArguments,
});
export type McpAppPageRow = typeof McpAppPageRow.Type;

export const McpAppPagesApp = Schema.Struct({
  /** Tool-name prefix before the first "." (Executor's slug): the unit of hiding and call scoping. */
  id: TrimmedNonEmptyString,
  pages: Schema.Array(McpAppPage),
  /**
   * The model-visible page tool that opens the app for one Plana project: `pageTool` of a page
   * whose input schema takes `project: { app, desk, key }` (strings) and nothing else required.
   * Open it with `arguments: { project }`. Absent when the app has none or is hidden.
   */
  projectTool: Schema.optionalKey(TrimmedNonEmptyString),
  /** Empty for hidden apps. */
  rows: Schema.Array(McpAppPageRow),
});
export type McpAppPagesApp = typeof McpAppPagesApp.Type;

/** Failures are states, so a denial is a cached answer and nothing retries on its own. */
export const McpAppPagesState = Schema.Union([
  Schema.TaggedStruct("off", {}),
  Schema.TaggedStruct("ready", {
    server: McpServerName,
    apps: Schema.Array(McpAppPagesApp),
    /** Visible apps whose list_items rows were deferred by this request. */
    rowApps: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  }),
  Schema.TaggedStruct("denied", { server: McpServerName, detail: Schema.String }),
  Schema.TaggedStruct("unreachable", { server: McpServerName, detail: Schema.String }),
]);
export type McpAppPagesState = typeof McpAppPagesState.Type;

export const McpAppListPagesInput = Schema.Struct({
  /** Omit to load all visible apps' rows. An empty list requests only the catalog. */
  rowApps: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type McpAppListPagesInput = typeof McpAppListPagesInput.Type;

export const McpAppOpenPageInput = Schema.Struct({
  ...McpAppPageTarget,
  // Older servers must reject speculative opens instead of stripping an unknown flag and running them.
  reuseCatalog: Schema.optionalKey(
    Schema.Union([Schema.Boolean, Schema.Literal("fresh-read-only")]),
  ),
  /** Optional per-frame document id so the server can pre-sign the document URL in one round-trip. */
  documentId: Schema.optionalKey(TrimmedNonEmptyString),
  arguments: ToolArguments,
});
export type McpAppOpenPageInput = typeof McpAppOpenPageInput.Type;

export const McpAppPageVisit = Schema.Union([
  Schema.TaggedStruct("case", {
    app: Schema.NonEmptyString,
    desk: Schema.NonEmptyString,
    key: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("files", {}),
  Schema.TaggedStruct("app", {}),
]);
export type McpAppPageVisit = typeof McpAppPageVisit.Type;

export const McpAppPageOpened = Schema.Struct({
  /** A `McpAppReference`, read with `readMcpAppReference` as thread items are. */
  document: Schema.Unknown,
  /** Pre-signed inline asset URL & proof when `documentId` was supplied on the open request. */
  documentAsset: Schema.optionalKey(
    Schema.Struct({
      relativeUrl: AssetCreateUrlResult.fields.relativeUrl,
      expiresAt: Schema.Number,
      mcpAppDocumentProof: TrimmedNonEmptyString,
    }),
  ),
  toolCall: Schema.Struct({
    /** The tool that opened this page, for hostContext.toolInfo in ui/initialize. */
    tool: Schema.optionalKey(Schema.Unknown),
    readOnlyTools: Schema.optionalKey(Schema.Array(Schema.String)),
    arguments: ToolArguments,
    result: McpAppCallToolResult,
  }),
});
export type McpAppPageOpened = typeof McpAppPageOpened.Type;

export const McpAppSubscribePagesChangedInput = Schema.Struct({});
export type McpAppSubscribePagesChangedInput = typeof McpAppSubscribePagesChangedInput.Type;

export const McpAppPagesChangedEvent = Schema.Struct({
  /** When set, only this app's pages/rows need refreshing; omitted means all apps. */
  app: Schema.optionalKey(TrimmedNonEmptyString),
  /** The server's app catalog changed (an app was installed or its tools changed): re-list, but leave open pages alone. */
  catalog: Schema.optionalKey(Schema.Literal(true)),
});
export type McpAppPagesChangedEvent = typeof McpAppPagesChangedEvent.Type;
