import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { BookmarkIcon, CheckIcon, FileTextIcon, AppWindowIcon } from "lucide-react";
import { lazy, Suspense, useState, useEffect } from "react";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { usePlanaAuth } from "~/auth/planaAuthClient";
import { resolveAssetUrl } from "~/assets/assetUrls";
import { assetEnvironment } from "~/state/assets";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { planaCatalog, privateDocumentApp, saveAnswer } from "../projectSidebarState";
import {
  attachments,
  documents,
  emptyDraft,
  titleFor,
  type Entry,
  type Draft,
  type Part,
} from "./files";

export const localDocumentsEnabled =
  import.meta.env.DEV &&
  !!import.meta.env.VITE_HOSTED_APP_CHANNEL &&
  typeof location !== "undefined" &&
  ["localhost", "127.0.0.1"].includes(location.hostname);

export type Source =
  | {
      kind: "answer";
      text: string;
      thread: ScopedThreadRef | null;
      run: string | null;
      environmentId: EnvironmentId;
      messageId: string;
    }
  | { kind: "html"; title: string; environmentId: EnvironmentId; attachmentId: string };

const Workspace = lazy(() => import("./Workspace"));

function useDocumentTarget(environmentId: EnvironmentId) {
  const { orgId, userId } = usePlanaAuth();
  const catalog = useAtomValue(planaCatalog);
  if (!userId || !orgId || catalog?.environmentId !== environmentId || !catalog.app) return null;
  const app = privateDocumentApp(catalog.shown);
  if (!app && privateDocumentApp(catalog.pages.apps)) return null;
  return { scope: JSON.stringify([orgId, userId, environmentId, catalog.app.id]), app };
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
  const save = async () => {
    if (!scope || saving || saved === id) return;
    setSaving(true);
    try {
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
          text: source.kind === "answer" ? source.text : "",
          visualizations: parts.flatMap((p) =>
            p.type === "html" ? [{ title: p.title, body: p.body }] : [],
          ),
        });
        if (!ok) throw Error();
      } else {
        await documents(scope).saveDocument({ ...emptyDraft(title, parts), sourceId: sourceKey });
      }
      setSaved(id);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not save file`,
        description: error instanceof Error ? error.message : "",
      });
    } finally {
      setSaving(false);
    }
  };
  if (!scope) return null;
  const label = saving ? gt`Saving…` : saved === id ? gt`Saved` : gt`Save`;
  const html = source.kind === "html";
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          aria-label={label}
          size={html ? "icon-xs" : "xs"}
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
    </SharedTooltipTrigger>
  );
}

export function DocumentSidebar({ environmentId }: { environmentId: EnvironmentId }) {
  const scope = useDocumentTarget(environmentId)?.scope;
  return scope ? <RecentDocuments scope={scope} key={scope} /> : null;
}
export function RecentDocuments({
  scope,
  onPick,
}: {
  scope: string;
  onPick?: (draft: Draft | null) => void;
}) {
  const gt = useGT();
  const [rows, setRows] = useState<Entry[]>([]);
  const [selected, setSelected] = useState<Draft | null | undefined>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the sidebar in sync with completed IndexedDB writes
  useEffect(() => {
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void documents(scope)
        .library()
        .then(
          (entries) => {
            if (generation === current) setRows(entries.filter((e) => !e.archived).slice(0, 4));
          },
          () => {
            if (generation === current) setRows([]);
          },
        );
    };
    refresh();
    window.addEventListener("plana:documents-changed", refresh);
    return () => {
      generation++;
      window.removeEventListener("plana:documents-changed", refresh);
    };
  }, [scope]);
  const pick = onPick ?? setSelected;
  const open = async (entry: Entry) => {
    try {
      pick(await documents(scope).getDocument(entry.id, entry.version));
    } catch {
      toastManager.add({ type: "error", title: gt`Could not open file.` });
    }
  };
  return (
    <>
      <SidebarMenuItem>
        <SidebarMenuButton size="sm" onClick={() => pick(null)}>
          <AppWindowIcon className="size-4" />
          <span className="min-w-0 flex-1 truncate">{gt`Working documents`}</span>
        </SidebarMenuButton>
        {rows.length > 0 && (
          <SidebarMenuSub>
            {rows.map((entry) => (
              <SidebarMenuSubItem key={entry.id}>
                <SidebarMenuSubButton
                  render={<button type="button" />}
                  size="sm"
                  onClick={() => void open(entry)}
                  title={entry.name}
                >
                  <FileTextIcon />
                  <span className="truncate">{entry.name}</span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ))}
          </SidebarMenuSub>
        )}
      </SidebarMenuItem>
      {selected !== undefined && (
        <Suspense fallback={null}>
          <Workspace scope={scope} initial={selected} close={() => setSelected(undefined)} />
        </Suspense>
      )}
    </>
  );
}
