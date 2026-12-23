import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";

import { FileSurfaceLoading } from "../components/files/fileSurfaceChrome";
import { PreviewPanelShell } from "../components/preview/PreviewPanelShell";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useScratchProject } from "../hooks/useScratchProject";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { planaNewChat, startProjectChat } from "./projectChat";
import type { ProjectFileTarget } from "./projectSidebar.logic";
import { planaSidebarView, projectPageFile } from "./projectSidebarState";

const loadProjectFilePreview = () => import("./ProjectFilePreview");
const ProjectFilePreview = lazy(loadProjectFilePreview);

export function ProjectPageFilePanel({
  environmentId,
  appId,
}: {
  environmentId: EnvironmentId;
  appId: string;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preload file preview chunk while viewing a project page so clicking a file opens without chunk latency
  useEffect(() => {
    void loadProjectFilePreview().catch(() => undefined);
  }, []);
  const file = useAtomValue(projectPageFile);
  return file?.environmentId === environmentId && file.appId === appId ? (
    <PageFile environmentId={environmentId} file={file} />
  ) : null;
}

function PageFile({
  environmentId,
  file,
}: {
  environmentId: EnvironmentId;
  file: ProjectFileTarget;
}) {
  const view = useAtomValue(planaSidebarView(environmentId, file.appId));
  const sheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const chat = useAtomValue(planaNewChat);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  if (view._tag !== "project" || view.desk !== file.desk || view.caseKey !== file.caseKey)
    return null;
  const onClose = () => appAtomRegistry.set(projectPageFile, null);
  const onNewChat =
    chat?.project &&
    chat.environmentId === environmentId &&
    chat.app.id === file.appId &&
    chat.project.desk === file.desk &&
    chat.project.key === file.caseKey
      ? async () =>
          (await startProjectChat(chat, { router, handleNewThread, openScratchProject }))?.draftId
      : undefined;
  const panel = (
    <PreviewPanelShell
      mode={sheet ? "sheet" : "inline"}
      open
      workspaceArea
      widthStorageKey="t3code:project-file-panel-width"
    >
      <div className="flex min-h-0 flex-1 flex-col in-data-[preview-panel-mode=inline]:pt-2.5">
        <Suspense fallback={<FileSurfaceLoading />}>
          <ProjectFilePreview
            key={JSON.stringify([environmentId, file.appId, file.desk, file.caseKey, file.key])}
            file={file}
            environmentId={environmentId}
            onNewChat={onNewChat}
            onClose={onClose}
          />
        </Suspense>
      </div>
    </PreviewPanelShell>
  );
  return sheet ? (
    <RightPanelSheet open onClose={onClose} animationDurationMs={0}>
      {panel}
    </RightPanelSheet>
  ) : (
    panel
  );
}
