import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import {
  SidebarThreadRow,
  type SidebarProviderEntry,
} from "../components/sidebar/SidebarThreadRow";
import { resolveSidebarRowLayout } from "../components/sidebar/sidebarRowLayout";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useClientSettings } from "../hooks/useSettings";
import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { useAcknowledgeThreadWoke, useThreadActions } from "../hooks/useThreadActions";
import { useServerConfigs } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

const PLANA_SIDEBAR_ROW_LAYOUT = resolveSidebarRowLayout({
  top: ["title", "spacer", "time"],
  middle: [],
  bottom: [],
  hidden: [
    "projectIcon",
    "projectName",
    "environment",
    "branch:wide",
    "terminals",
    "pullRequest",
    "issues",
    "agents",
    "subagents",
  ],
});

const EMPTY_PROVIDER_MAP: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const readOpensPullRequestsFalse = () => false;
const noop = () => undefined;

/** A conversation row composing T3's `SidebarThreadRow` in Plana's compact style. */
export function PlanaThreadRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: EnvironmentProject | null;
  readonly projectCwd: string | null;
  readonly isActive: boolean;
  readonly onOpen: () => void;
}): ReactNode {
  const gt = useGT();
  const m = useMessages();
  const { thread } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const serverConfigs = useServerConfigs();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  const { settleThread, unsettleThread, snoozeThread, unsnoozeThread, confirmAndUnpinThread } =
    useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });

  const [isRenaming, setIsRenaming] = useState(false);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [originalTitle, setOriginalTitle] = useState("");

  const startRename = (title: string) => {
    setOriginalTitle(title);
    setRenamingTitle(title);
    setIsRenaming(true);
  };

  const commitRename = (ref: ScopedThreadRef, nextTitle: string) => {
    setIsRenaming(false);
    if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return;
    const trimmed = nextTitle.trim();
    if (trimmed.length === 0) {
      toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
      return;
    }
    if (trimmed === originalTitle) return;
    void (async () => {
      const result = await updateThreadMetadata({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to rename thread`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const { openMenu } = useThreadActionMenu({
    threadRef,
    projectCwd: props.projectCwd,
    canShareWithGuest: false,
    onStartRename: () => startRename(thread.title),
  });

  const configLoaded = serverConfigs.has(thread.environmentId);
  const displayThread = thread.title ? thread : { ...thread, title: gt`New conversation` };

  return (
    <SidebarThreadRow
      dragOverPinned={false}
      dropVerb={null}
      environmentLabel={null}
      environmentMachine="server"
      isActive={props.isActive}
      isPinned={thread.pinnedAt != null}
      isRenaming={isRenaming}
      isRouteThread={props.isActive}
      jumpLabel={null}
      layout={PLANA_SIDEBAR_ROW_LAYOUT}
      onAcknowledgeWoke={acknowledgeWoke}
      onActionSweepStart={noop}
      onCancelRename={() => setIsRenaming(false)}
      onCommitRename={commitRename}
      onContextMenu={(_ref, position, source) => openMenu(position, source)}
      onSettle={(ref) => void settleThread(ref)}
      onSnooze={(ref, preset) => void snoozeThread(ref, preset.snoozedUntil)}
      onStartRename={(_ref, title) => startRename(title)}
      onThreadActivate={() => props.onOpen()}
      onThreadClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        props.onOpen();
      }}
      onUnpin={(ref) => void confirmAndUnpinThread(ref)}
      onUnsettle={(ref) => void unsettleThread(ref)}
      onUnsnooze={(ref) => void unsnoozeThread(ref)}
      onRenameTitleChange={setRenamingTitle}
      pinningSupported={configLoaded}
      project={props.project}
      projectDisplayName={null}
      providerEntryByInstanceId={EMPTY_PROVIDER_MAP}
      readOpensPullRequestsInRightPanel={readOpensPullRequestsFalse}
      renamingTitle={renamingTitle}
      settlementSupported={configLoaded}
      snoozeSupported={false}
      snoozeWakeLabelText={null}
      sweepAction={null}
      thread={displayThread}
      timestampFormat={timestampFormat}
      variant="card"
      variantAction={thread.settledOverride === "settled" ? "unsettle" : "settle"}
      wokeAt={null}
    />
  );
}
