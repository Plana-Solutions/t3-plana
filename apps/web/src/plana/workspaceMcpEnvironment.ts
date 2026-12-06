import { useAtomValue } from "@effect/atom-react";
import { createWorkspaceMcpEnvironmentAtoms } from "@t3tools/client-runtime/state/mcp-apps";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";

export const workspaceMcpEnvironment = createWorkspaceMcpEnvironmentAtoms(connectionAtomRuntime);

/** The environment serving workspace MCP apps: the primary, else the active connected one. */
export const workspaceMcpEnvironmentIdAtom = Atom.make(
  (get): EnvironmentId | null => get(primaryEnvironmentIdAtom) ?? get(globalEnvironmentIdAtom),
).pipe(Atom.withLabel("web-workspace-mcp-environment-id"));

/** That environment's `workspaceMcp.url` setting; empty when unconfigured or disconnected. */
export const workspaceMcpEndpointAtom = Atom.make((get): string => {
  const environmentId = get(workspaceMcpEnvironmentIdAtom);
  if (environmentId === null) return "";
  return get(serverEnvironment.settingsValueAtom(environmentId))?.workspaceMcp.url ?? "";
}).pipe(Atom.withLabel("web-workspace-mcp-endpoint"));

export function useWorkspaceMcpEnvironmentId(): EnvironmentId | null {
  return useAtomValue(workspaceMcpEnvironmentIdAtom);
}
