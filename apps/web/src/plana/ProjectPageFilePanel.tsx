import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

import { FileSurfaceLoading } from "../components/files/fileSurfaceChrome";
import { PreviewPanelShell } from "../components/preview/PreviewPanelShell";
import { RightPanelSheet } from "../components/RightPanelSheet";
import type { ComposerThreadTarget } from "../composerDraftStore";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { planaNewChat, startProjectChat, useProjectChatActions } from "./projectChat";
import { findPropertyApp, type ProjectFileTarget } from "./projectSidebar.logic";
import { planaCatalogFor, planaSidebarView, projectPageFile } from "./projectSidebarState";

const ProjectFilePreview = lazy(() => import("./ProjectFilePreview"));

export function ProjectPageFilePanel({
  environmentId,
  appId,
  draft,
}: {
  environmentId: EnvironmentId;
  appId: string;
  draft?: ComposerThreadTarget;
}) {
  const file = useAtomValue(projectPageFile);
  return file?.environmentId === environmentId && file.appId === appId ? (
    <PageFile environmentId={environmentId} file={file} draft={draft} />
  ) : null;
}

function PageFile({
  environmentId,
  file,
  draft,
}: {
  environmentId: EnvironmentId;
  file: ProjectFileTarget;
  draft: ComposerThreadTarget | undefined;
}) {
  const view = useAtomValue(planaSidebarView(environmentId, file.appId));
  const sheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const chat = useAtomValue(planaNewChat);
  const actions = useProjectChatActions();
  const catalog = useAtomValue(planaCatalogFor(environmentId));
  if (
    draft &&
    (!catalog?.app ||
      !findPropertyApp(catalog.shown, file.appId) ||
      catalog.livePages?.server !== "executor")
  )
    return null;
  // ChatView matches the draft's project directly. The sidebar can be on another app.
  if (
    !draft &&
    (view._tag !== "project" || view.desk !== file.desk || view.caseKey !== file.caseKey)
  )
    return null;
  const onClose = () => appAtomRegistry.set(projectPageFile, null);
  const onNewChat =
    chat?.project &&
    chat.environmentId === environmentId &&
    chat.app.id === file.appId &&
    chat.project.desk === file.desk &&
    chat.project.key === file.caseKey
      ? async () => (await startProjectChat(chat, actions))?.draftId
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
            onNewChat={draft ? async () => draft : onNewChat}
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
