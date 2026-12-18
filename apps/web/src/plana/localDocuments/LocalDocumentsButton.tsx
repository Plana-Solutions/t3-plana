import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import {
  parseExecutorDeskScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { BookmarkIcon, CheckIcon, AppWindowIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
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
import { planaCatalog, devDocumentAppId, documentApp, saveAnswer } from "../projectSidebarState";
import { orchestrationEnvironment } from "~/state/orchestration";
import { readThreadShell } from "~/state/entities";
import { findPropertyApp, isExecutorAppLink, linkedCase } from "../projectSidebar.logic";
import {
  projectLink,
  attachments,
  originatingThread,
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

export const documentSaveEnabled = localDocumentsEnabled || devDocumentAppId !== null;

export type Source =
  | {
      kind: "answer";
      text: string;
      thread: ScopedThreadRef | null;
      run: string | null;
      environmentId: EnvironmentId;
      messageId: string;
    }
  | {
      kind: "html";
      thread: ScopedThreadRef | null;
      title: string;
      environmentId: EnvironmentId;
      attachmentId: string;
    };

const Workspace = lazy(() => import("./Workspace"));

export function useDocumentTarget(environmentId: EnvironmentId) {
  const { orgId, userId } = usePlanaAuth();
  const catalog = useAtomValue(planaCatalog);
  if (!userId || !orgId || catalog?.environmentId !== environmentId || !catalog.app) return null;
  const app = documentApp(catalog.shown);
  if (devDocumentAppId && (!app || catalog.app.id !== devDocumentAppId)) return null;
  if (
    !app &&
    catalog.pages.apps.some(
      (candidate) =>
        candidate.pages.some(
          (page) => page.sidebar && page.pageTool === candidate.id + ".artifacts.library",
        ) && !catalog.shown.some((shown) => shown.id === candidate.id),
    )
  )
    return null;
  return {
    appId: catalog.app.id,
    shown: catalog.shown,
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
  const loadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
  });
  const loadArchive = useAtomQueryRunner(orchestrationEnvironment.archivedShellSnapshot, {
    refresh: true,
    reportFailure: false,
  });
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
    const supportsProjects = !app || app.projectTool === app.id + ".artifacts.library";
    const origin = supportsProjects ? originatingThread(source) : null;
    const thread = origin && readThreadShell(origin);
    let issues = thread?.issues;
    if (origin && !thread) {
      const result = await loadFamily({ environmentId, input: { threadId: origin.threadId } });
      if (result._tag !== "Success") throw Error();
      let parent = result.value.threads.find((entry) => entry.id === origin.threadId);
      if (!parent) {
        // Family reads exclude archived chats. Only the archive snapshot includes their issue links.
        const archive = await loadArchive({ environmentId, input: {} });
        if (archive._tag !== "Success") throw Error();
        parent = archive.value.threads.find((entry) => entry.id === origin.threadId);
      }
      // A deleted original can still have visible answers in a fork. Never borrow the fork's links.
      issues = parent?.issues;
    }
    const links = issues?.filter((issue) => isExecutorAppLink(issue, null));
    const link = linkedCase(links, target.appId);
    const desk = link && parseExecutorDeskScope(link.scope);
    const project =
      desk && link && (desk.app === target.appId || findPropertyApp(target.shown, desk.app))
        ? { ...desk, key: link.key }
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
      : devDocumentAppId
        ? gt`Share with colleagues`
        : gt`Save`;
  const html = source.kind === "html";
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          aria-label={devDocumentAppId ? undefined : label}
          size={html && !devDocumentAppId ? "icon-xs" : "xs"}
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
      {devDocumentAppId && (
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
}: {
  environmentId: EnvironmentId;
  project?: DocumentProject | undefined;
}) {
  const scope = useDocumentTarget(environmentId)?.scope;
  return scope ? <LibraryLauncher scope={scope} project={project} key={scope} /> : null;
}

export function LibraryLauncher({
  scope,
  project,
  render,
}: {
  scope: string;
  project?: DocumentProject | undefined;
  render?: (open: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {render ? (
        render(() => setOpen(true))
      ) : (
        <DocumentLibraryButton onClick={() => setOpen(true)} />
      )}
      {open && (
        <Suspense fallback={null}>
          <Workspace scope={scope} project={project} close={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}

export function DocumentLibraryButton({ onClick }: { onClick: () => void }) {
  const gt = useGT();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton size="sm" onClick={onClick}>
        <AppWindowIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{gt`Working documents`}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
