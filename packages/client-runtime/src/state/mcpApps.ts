import { WS_METHODS } from "@t3tools/contracts";
import { MCP_APP_COLOR_SCHEME_PARAM } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HttpClient } from "effect/http";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { mintMediaTicketWithBaseUrl } from "./deviceHubAccess.ts";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createMcpAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    callTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:call-tool",
      tag: WS_METHODS.mcpAppsCallTool,
    }),
    toolInfo: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    /** The tool definition an app reads from its host context. */
    toolInfoQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    readResource: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:read-resource",
      tag: WS_METHODS.mcpAppsReadResource,
    }),
    updateModelContext: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:update-model-context",
      tag: WS_METHODS.mcpAppsUpdateModelContext,
    }),
  };
}

export function createWorkspaceMcpEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  const events = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-stream:workspace-mcp:events",
    tag: WS_METHODS.workspaceMcpSubscribeEvents,
  });
  return {
    events,
    pages: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:workspace-mcp:pages",
      tag: WS_METHODS.workspaceMcpListPages,
      refreshTrigger: ({ environmentId }) => events({ environmentId, input: {} }),
    }),
    listPages: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:workspace-mcp:list-pages",
      tag: WS_METHODS.workspaceMcpListPages,
      concurrency: { mode: "latest", key: ({ environmentId }) => environmentId },
    }),
    callTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:workspace-mcp:call-tool",
      tag: WS_METHODS.workspaceMcpCallTool,
    }),
    /** Resolves an authenticated iframe URL for `/api/workspace-mcp-apps/ui` across web, desktop, and relay. */
    resolveUiUrl: createEnvironmentCommand(runtime, {
      label: "environment-command:workspace-mcp:resolve-ui-url",
      execute: Effect.fn("workspaceMcp.resolveUiUrl")(function* (input: {
        readonly uiUrl: string;
        readonly colorScheme: "light" | "dark";
      }) {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const preparedOption = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(preparedOption)) {
          return yield* new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            message: "Environment is not connected.",
          });
        }
        const prepared = preparedOption.value;
        if (prepared.httpAuthorization === null) {
          const url = new URL(input.uiUrl, prepared.httpBaseUrl);
          url.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, input.colorScheme);
          return url.toString();
        }
        const { httpBaseUrl, ticket } = yield* mintMediaTicketWithBaseUrl(prepared);
        const url = new URL(input.uiUrl, httpBaseUrl);
        url.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, input.colorScheme);
        url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
        return url.toString();
      }),
    }),
  };
}
