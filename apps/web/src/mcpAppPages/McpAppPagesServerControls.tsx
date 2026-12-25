import { useAtomValue } from "@effect/atom-react";
import { isManagedSettingPath, type EnvironmentId, type McpServerConfig } from "@t3tools/contracts";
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

const usePagesServer = (environmentId: EnvironmentId) =>
  useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.mcpAppPages.server ?? "";

export function useCanSelectMcpAppPagesServer(
  environmentId: EnvironmentId,
  config: McpServerConfig | undefined,
): boolean {
  const policy = useManagedPolicy(environmentId);
  return config?.transport.type === "http" && !isManagedSettingPath(policy, "mcpAppPages.server");
}

export function McpAppPagesServerBadge({
  environmentId,
  server,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: string;
}): ReactNode {
  const gt = useGT();
  if (usePagesServer(environmentId) !== server) return null;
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

export function McpAppPagesServerMenuItem({
  environmentId,
  server,
  config,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: string;
  readonly config: McpServerConfig;
}): ReactNode {
  const gt = useGT();
  const m = useMessages();
  const current = usePagesServer(environmentId);
  const canSelect = useCanSelectMcpAppPagesServer(environmentId, config);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  if (!canSelect) return null;
  const shown = current === server;
  return (
    <MenuItem
      onClick={() =>
        void save({
          environmentId,
          input: { patch: { mcpAppPages: { server: shown ? "" : server } } },
        }).then((result) =>
          toastManager.add(
            result._tag === "Failure"
              ? {
                  type: "error",
                  title: gt`Couldn't change which apps the sidebar shows`,
                  description: formatEnvironmentQueryError(result.cause, m),
                }
              : {
                  type: "success",
                  title: shown
                    ? gt`Apps from ${{ server }} no longer show in the sidebar`
                    : gt`Apps from ${{ server }} now show in the sidebar`,
                },
          ),
        )
      }
    >
      {shown ? <T>Hide apps from the sidebar</T> : <T>Show apps in the sidebar</T>}
    </MenuItem>
  );
}
