import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

// The producing tool call restricts each app to its source server.
const McpAppTarget = {
  threadId: ThreadId,
  itemId: TurnItemId,
};

export const McpAppCallToolInput = Schema.Struct({
  ...McpAppTarget,
  name: TrimmedNonEmptyString,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
});
export type McpAppCallToolInput = typeof McpAppCallToolInput.Type;

export const McpAppCallToolResult = Schema.Struct({
  content: Schema.Array(Schema.Unknown),
  structuredContent: Schema.optional(Schema.Unknown),
  isError: Schema.optional(Schema.Boolean),
  _meta: Schema.optional(Schema.Unknown),
});
export type McpAppCallToolResult = typeof McpAppCallToolResult.Type;

export const McpAppToolInfoInput = Schema.Struct({
  ...McpAppTarget,
  name: TrimmedNonEmptyString,
});
export type McpAppToolInfoInput = typeof McpAppToolInfoInput.Type;

export const McpAppToolInfo = Schema.Struct({
  callable: Schema.Boolean,
  readOnly: Schema.Boolean,
  title: Schema.optional(Schema.String),
  tool: Schema.optional(Schema.Unknown),
});
export type McpAppToolInfo = typeof McpAppToolInfo.Type;

export const McpAppReadResourceInput = Schema.Struct({
  ...McpAppTarget,
  uri: TrimmedNonEmptyString,
});
export type McpAppReadResourceInput = typeof McpAppReadResourceInput.Type;

export const McpAppReadResourceResult = Schema.Struct({
  contents: Schema.Array(Schema.Unknown),
});
export type McpAppReadResourceResult = typeof McpAppReadResourceResult.Type;

/** Replaces prior context; no content clears it. */
export const McpAppUpdateModelContextInput = Schema.Struct({
  ...McpAppTarget,
  conversationThreadId: ThreadId,
  content: Schema.optional(Schema.Array(Schema.Unknown)),
  structuredContent: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type McpAppUpdateModelContextInput = typeof McpAppUpdateModelContextInput.Type;

export const McpAppRequestErrorReason = Schema.Literals([
  "not-an-app",
  "provider-unsupported",
  "session-stopped",
  "tool-not-callable",
  "unsupported-content",
  "request-failed",
]);
export type McpAppRequestErrorReason = typeof McpAppRequestErrorReason.Type;

export class McpAppRequestError extends Schema.TaggedError<McpAppRequestError>()(
  "McpAppRequestError",
  {
    threadId: ThreadId,
    reason: McpAppRequestErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-an-app":
        return "This tool call has no MCP app.";
      case "provider-unsupported":
        return "This thread's provider cannot run MCP app requests.";
      case "session-stopped":
        return "The app's thread is not running. Send a message in the thread that created it to use the app again.";
      case "tool-not-callable":
        return "This app cannot call that tool.";
      case "unsupported-content":
        return "Only text and structured content are supported.";
      case "request-failed":
        return "The app's MCP server request failed.";
    }
  }
}

export const WorkspaceMcpAppPermissions = Schema.Struct({
  camera: Schema.optionalKey(Schema.Record(Schema.String, Schema.Never)),
  microphone: Schema.optionalKey(Schema.Record(Schema.String, Schema.Never)),
  geolocation: Schema.optionalKey(Schema.Record(Schema.String, Schema.Never)),
  clipboardWrite: Schema.optionalKey(Schema.Record(Schema.String, Schema.Never)),
});

export const WorkspaceMcpAppPage = Schema.Struct({
  slug: Schema.String,
  label: Schema.String,
  section: Schema.String,
  icon: Schema.String,
  badge: Schema.optional(Schema.String),
  hasSidebarItems: Schema.optional(Schema.Boolean),
  uri: Schema.String,
  mimeType: Schema.Literal("text/html;profile=mcp-app"),
  version: Schema.optional(Schema.String),
  permissions: Schema.optional(WorkspaceMcpAppPermissions),
  uiUrl: Schema.String,
});
export type WorkspaceMcpAppPage = typeof WorkspaceMcpAppPage.Type;

export const WorkspaceMcpAppSidebarItem = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  subtitle: Schema.optional(Schema.String),
  badge: Schema.optional(Schema.String),
  uri: Schema.String,
});
export type WorkspaceMcpAppSidebarItem = typeof WorkspaceMcpAppSidebarItem.Type;

export const WorkspaceMcpAppsStatus = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  host: Schema.String,
  discoveredSlugs: Schema.Array(Schema.String),
  lastFetchedAt: Schema.Number,
  error: Schema.optional(Schema.String),
});
export type WorkspaceMcpAppsStatus = typeof WorkspaceMcpAppsStatus.Type;

export const WorkspaceMcpAppsPayload = Schema.Struct({
  pages: Schema.Array(WorkspaceMcpAppPage),
  sidebarItemsBySlug: Schema.Record(Schema.String, Schema.Array(WorkspaceMcpAppSidebarItem)),
  status: WorkspaceMcpAppsStatus,
});
export type WorkspaceMcpAppsPayload = typeof WorkspaceMcpAppsPayload.Type;

export const WorkspaceMcpEvent = Schema.Struct({
  type: Schema.Literals(["connected", "resources_changed"]),
  ts: Schema.Number,
});
export type WorkspaceMcpEvent = typeof WorkspaceMcpEvent.Type;

export const WorkspaceMcpListPagesInput = Schema.Struct({
  refresh: Schema.optional(Schema.Boolean),
});
export type WorkspaceMcpListPagesInput = typeof WorkspaceMcpListPagesInput.Type;

export const WorkspaceMcpCallToolInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
  workspace: Schema.String,
});
export type WorkspaceMcpCallToolInput = typeof WorkspaceMcpCallToolInput.Type;

export const WorkspaceMcpErrorReason = Schema.Literals([
  "not-configured",
  "unknown-app",
  "workspace-mismatch",
  "invalid-input",
  "request-failed",
]);
export type WorkspaceMcpErrorReason = typeof WorkspaceMcpErrorReason.Type;

export class WorkspaceMcpError extends Schema.TaggedError<WorkspaceMcpError>()(
  "WorkspaceMcpError",
  {
    reason: WorkspaceMcpErrorReason,
    slug: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-configured":
        return "Workspace MCP Apps server is not configured.";
      case "unknown-app":
        return this.slug
          ? `Unknown workspace MCP app "${this.slug}".`
          : "Unknown workspace MCP app.";
      case "workspace-mismatch":
        return "The workspace changed. Reload the app.";
      case "invalid-input":
        return "Invalid slug or tool name.";
      case "request-failed":
        return "Workspace MCP request failed.";
    }
  }
}
