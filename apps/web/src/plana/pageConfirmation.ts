import type { ManagedPolicySummary } from "@t3tools/contracts";
import { EXECUTOR_MCP_SERVER } from "@t3tools/shared/planaExecutor";

export function isManagedExecutor(
  settings: {
    readonly mcpAppPages: { readonly server: string };
    readonly mcpServers: { readonly executor?: { readonly enabled: boolean } };
  } | null,
  policy: Pick<ManagedPolicySummary, "lockedSettings"> | undefined,
): boolean {
  const locked = (path: string) =>
    policy?.lockedSettings.some((entry) => entry === path || path.startsWith(`${entry}.`)) === true;
  return (
    settings?.mcpAppPages.server === EXECUTOR_MCP_SERVER &&
    settings.mcpServers.executor?.enabled === true &&
    locked("mcpAppPages.server") &&
    locked("mcpServers.executor")
  );
}
