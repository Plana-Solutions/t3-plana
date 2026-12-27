import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { ThreadId, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { BookmarkIcon, CheckIcon, AppWindowIcon } from "lucide-react";
import { useState, type ComponentProps } from "react";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { usePlanaAuth } from "~/auth/planaAuthClient";
import { resolveAssetUrl } from "~/assets/assetUrls";
import { assetEnvironment } from "~/state/assets";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  planaCatalog,
  stagingDocumentAppId,
  documentApp,
  documentLibraryTool,
  hasDocumentLibrary,
  readThreadProject,
  saveAnswer,
} from "../projectSidebarState";
import {
  isDocumentProject,
  projectLink,
  attachments,
  documents,
  emptyDraft,
  titleFor,
  type DocumentProject,
  type Part,
} from "./files";

export const localDocumentsEnabled =
  import.meta.env.DEV &&
  !!import.meta.env.VITE_HOSTED_APP_CHANNEL &&
  typeof location !== "undefined" &&
  ["localhost", "127.0.0.1"].includes(location.hostname);

export const documentSaveEnabled = localDocumentsEnabled || stagingDocumentAppId !== null;

export type Source = {
  environmentId: EnvironmentId;
  thread: ScopedThreadRef | null;
  sourceThreadId: ThreadId | undefined;
} & (
  | { kind: "answer"; text: string; run: string | null; messageId: string }
  | { kind: "html"; title: string; attachmentId: string }
);

export function useDocumentTarget(environmentId: EnvironmentId) {
  const { orgId, userId } = usePlanaAuth();
  const catalog = useAtomValue(planaCatalog);
  if (!userId || !orgId || catalog?.environmentId !== environmentId || !catalog.app) return null;
  const app = documentApp(catalog.shown);
  if (stagingDocumentAppId && (!app || catalog.app.id !== stagingDocumentAppId)) return null;
  if (
    !app &&
    catalog.pages.apps.some(
      (candidate) =>
        hasDocumentLibrary(candidate) && !catalog.shown.some((shown) => shown.id === candidate.id),
    )
  )
    return null;
  return {
    appId: catalog.app.id,
    showCaseTool: catalog.app.showCaseTool,
    filesTool: catalog.app.filesTool,
    shown: catalog.shown,
    projectTool: app && app.projectTool === documentLibraryTool(app) ? app.projectTool : null,
    scope: JSON.stringify([orgId, userId, environmentId, catalog.app.id]),
    app,
  };
}

export function LocalDocumentsButton({ source }: { source: Source }) {
  const gt = useGT();
  const { environmentId } = source;
  const target = useDocumentTarget(environmentId);
  const scope = target?.scope;
  const app = target?.app;
  const connection = usePreparedConnection(environmentId);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const sourceId = JSON.stringify(
    source.kind === "answer" ? [source.thread?.threadId, source.messageId] : [source.attachmentId],
  );
  const id = app ? JSON.stringify([scope, sourceId, app.id]) : JSON.stringify([scope, sourceId]);
  if (!scope || !target) return null;
  const persist = async () => {
    const project =
      source.thread?.environmentId === environmentId &&
      source.sourceThreadId &&
      (!app || target.projectTool)
        ? await readThreadProject(
            appAtomRegistry,
            { environmentId, threadId: source.sourceThreadId },
            target,
          )
        : null;
    const refs = attachments(source);
    const parts: Part[] =
      source.kind === "answer" ? [{ type: "md", title: gt`Answer`, body: source.text }] : [];
    for (const ref of refs) {
      if (connection._tag !== "Some") throw Error();
      const result = await createUrl({
        environmentId,
        input: {
          resource: {
            _tag: "attachment",
            attachmentId: ref.attachmentId,
            fileName: htmlRenderFileName(ref.title),
            mimeType: "text/html",
            disposition: "inline",
          },
        },
      });
      if (result._tag !== "Success") throw Error();
      const url = resolveAssetUrl(connection.value.httpBaseUrl, result.value.relativeUrl);
      if (!url) throw Error(gt`Wait for the visualization to load and try again.`);
      const response = await fetch(url, { referrerPolicy: "no-referrer", redirect: "error" });
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html"))
        throw Error(gt`Could not load the visualization.`);
      parts.push({ type: "html", title: ref.title, body: await response.text() });
    }
    const name = source.kind === "answer" ? titleFor(source.text) : source.title;
    const title = name || gt`New document`;
    const sourceKey = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    if (app) {
      const ok = await saveAnswer(appAtomRegistry, environmentId, app, {
        name: title,
        source: sourceKey,
        ...(project ? { project } : {}),
        text: source.kind === "answer" ? source.text : "",
        visualizations: parts.flatMap((p) =>
          p.type === "html" ? [{ title: p.title, body: p.body }] : [],
        ),
      });
      if (!ok) throw Error();
    } else {
      await documents(scope).saveDocument({
        ...emptyDraft(title, parts),
        sourceId: sourceKey,
        links: project ? [projectLink(project, target.appId)] : [],
      });
    }
  };
  const save = async () => {
    if (saving || saved === id) return;
    setSaving(true);
    try {
      await persist();
      setSaved(id);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not save file`,
        description: error instanceof Error && error.message ? error.message : undefined,
      });
    }
    setSaving(false);
  };
  const label = saving
    ? gt`Saving…`
    : saved === id
      ? gt`Saved`
      : stagingDocumentAppId
        ? gt`Share with colleagues`
        : gt`Save`;
  const html = source.kind === "html";
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          aria-label={stagingDocumentAppId ? undefined : label}
          size={html && !stagingDocumentAppId ? "icon-xs" : "xs"}
          variant={html ? "glass" : "ghost-muted"}
          disabled={saving || saved === id}
          onClick={() => void save()}
        />
      }
    >
      {saved === id ? (
        <CheckIcon className="size-3 text-primary" />
      ) : (
        <BookmarkIcon className={html ? "size-3.5" : "size-3"} />
      )}
      {stagingDocumentAppId && (
        <span>
          {label} · {gt`Working documents`}
        </span>
      )}
    </SharedTooltipTrigger>
  );
}

export function DocumentSidebar({
  environmentId,
  project,
  onNavigate,
}: {
  environmentId: EnvironmentId;
  project?: DocumentProject | undefined;
  onNavigate?: (() => void) | undefined;
}) {
  const target = useDocumentTarget(environmentId);
  const linkOf = (value: DocumentProject | undefined) =>
    value ? projectLink(value, target?.appId) : null;
  // The title in the URL goes stale after a rename, so only the project's identity counts.
  const active = useLocation({
    select: ({ pathname, search }) =>
      pathname === `/${environmentId}/pages/local/documents` &&
      linkOf(isDocumentProject(search.project) ? search.project : undefined) === linkOf(project),
  });
  return target ? (
    <DocumentLibraryButton
      isActive={active}
      render={
        <Link
          to="/$environmentId/pages/local/documents"
          params={{ environmentId }}
          search={project ? { project } : {}}
          preload="intent"
          onClick={onNavigate}
        />
      }
    />
  ) : null;
}

export function DocumentLibraryButton(
  props: Pick<ComponentProps<typeof SidebarMenuButton>, "isActive" | "onClick" | "render">,
) {
  const gt = useGT();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton size="sm" {...props}>
        <AppWindowIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{gt`Working documents`}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
