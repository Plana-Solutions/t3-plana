import { isManagedSettingPath, type EnvironmentId, type McpServerConfig } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { AppWindowIcon } from "lucide-react";
import type { ReactNode } from "react";

import { MenuItem } from "../components/ui/menu";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { useManagedPolicy } from "../state/managedPolicy";
import { formatEnvironmentQueryError } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

function usePagesServer(environmentId: EnvironmentId): string {
  return useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.mcpAppPages.server ?? "";
}

/** Whether the user can toggle this server as the sidebar's app pages source. */
export function useCanSelectMcpAppPagesServer(
  environmentId: EnvironmentId,
  config: McpServerConfig | undefined,
): boolean {
  const policy = useManagedPolicy(environmentId);
  return config?.transport.type === "http" && !isManagedSettingPath(policy, "mcpAppPages.server");
}

/** Marks the Settings → Tools row of the server whose apps the sidebar shows. */
export function McpAppPagesServerBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly server: string;
}): ReactNode {
  const gt = useGT();
  if (usePagesServer(props.environmentId) !== props.server) return null;
  const label = gt`Its apps show in the sidebar.`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="img"
          aria-label={label}
          className="inline-flex shrink-0 cursor-default items-center rounded-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={label}
    >
      <AppWindowIcon aria-hidden className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

/** Picks the server whose apps the sidebar shows. Pages need an HTTP server. */
export function McpAppPagesServerMenuItem(props: {
  readonly environmentId: EnvironmentId;
  readonly server: string;
  readonly config: McpServerConfig;
}): ReactNode {
  const { environmentId, server } = props;
  const gt = useGT();
  const m = useMessages();
  const current = usePagesServer(environmentId);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  if (props.config.transport.type !== "http") return null;
  if (isManagedSettingPath(policy, "mcpAppPages.server")) return null;
  const shown = current === server;
  const toggle = async () => {
    const result = await save({
      environmentId,
      input: { patch: { mcpAppPages: { server: shown ? "" : server } } },
    });
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't change which apps the sidebar shows`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : shown
          ? { type: "success", title: gt`Apps from ${{ server }} no longer show in the sidebar` }
          : { type: "success", title: gt`Apps from ${{ server }} now show in the sidebar` },
    );
  };
  return (
    <MenuItem onClick={() => void toggle()}>
      {shown ? <T>Hide apps from the sidebar</T> : <T>Show apps in the sidebar</T>}
    </MenuItem>
  );
}
