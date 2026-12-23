import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { filePreviewKind, isWorkspacePreviewEntryPath } from "@t3tools/shared/filePreview";
import { SANDBOX_FILES_ROOT } from "@t3tools/shared/sandboxOutputs";
import { useGT } from "gt-react";
import { Button } from "../components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../components/ui/dialog";
import { HtmlRenderDocument } from "../components/files/BrowserDocumentFrame";
import { localDocumentsEnabled } from "./localDocuments/LocalDocumentsButton";
import { useRef, useState } from "react";

import { resolveAssetUrl } from "../assets/assetUrls";
import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import { FileSurfaceFailure } from "../components/files/fileSurfaceChrome";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import type { ProjectFileTarget } from "./projectSidebar.logic";
import { planaCatalog, presignProjectFile } from "./projectSidebarState";

const createUrlOptions = {
  refresh: true,
  reportFailure: false,
} as const;

function candidateSandboxPath(key: string): string | null {
  if (!/^orgs\/[^/]+\//.test(key)) return null;
  const path = key.split("/").slice(2).join("/");
  if (
    !/^(files|outputs|projects)\//.test(path) ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    return null;
  }
  return path;
}

export default function ProjectFilePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly file: ProjectFileTarget;
  readonly draft?: ScopedThreadRef | DraftId;
  readonly onNewChat?: (() => Promise<DraftId | undefined>) | undefined;
  readonly onClose?: () => void;
}) {
  const { environmentId, file, draft, onNewChat } = props;
  const { appId, desk, caseKey, key, name } = file;
  const gt = useGT();
  const catalog = useAtomValue(planaCatalog);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const connection = usePreparedConnection(environmentId);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, createUrlOptions);
  const [context, setContext] = useState<ReturnType<typeof mcpAppResourceContextRecord> | null>(
    null,
  );
  const pageTool = `${appId}.show_case`;
  const [report, setReport] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [direct, setDirect] = useState(false);
  const resolvedOnceRef = useRef(false);
  const sign = async (bypassCache?: boolean) => {
    const access = await presignProjectFile(appAtomRegistry, {
      environmentId,
      pageTool,
      name: `${appId}.files.presign`,
      desk,
      caseKey,
      key,
      ...(bypassCache ? { bypassCache: true } : {}),
    });
    if (!access) throw new Error(gt`Could not open file.`);
    return access;
  };
  const saveDirect = async () => {
    // Open synchronously for browsers that block popups after an async signature.
    const tab = typeof window.desktopBridge === "undefined" ? window.open("", "_blank") : null;
    if (tab) tab.opener = null;
    try {
      const { url } = await sign();
      if (tab) tab.location.href = url;
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) {
      tab?.close();
      throw error;
    }
  };
  const resolveUrl = useStableCallback(async (disposition?: "attachment") => {
    const candidate = canRead && connection._tag === "Some" ? candidateSandboxPath(key) : null;
    const mintSandboxUrl = (path: string) =>
      createUrl({
        environmentId,
        input: {
          resource: {
            _tag: "draft-workspace-file",
            cwd: SANDBOX_FILES_ROOT,
            path,
            ...(disposition || !isWorkspacePreviewEntryPath(path)
              ? { disposition: "attachment" as const }
              : {}),
          },
        },
      });
    // Overlap sandbox URL minting with Executor files.presign; only adopt if presign confirms the exact path.
    const speculativeAsset = candidate ? mintSandboxUrl(candidate).catch(() => null) : null;
    const isRetry = disposition === undefined && resolvedOnceRef.current;
    if (disposition === undefined) resolvedOnceRef.current = true;
    const access = await sign(isRetry);
    const { sandboxPath, modelContext } = access;
    setContext(
      modelContext
        ? mcpAppResourceContextRecord(
            {
              environmentId,
              appId,
              pageTool,
              arguments: { desk, key: caseKey },
              modelContext,
            },
            modelContext.name,
          )
        : null,
    );

    // Hosted sandboxes mount R2. T3's exact-file grants support remote range reads without R2 CORS.
    if (sandboxPath && canRead && connection._tag === "Some") {
      const result =
        speculativeAsset !== null && sandboxPath === candidate
          ? await speculativeAsset
          : await mintSandboxUrl(sandboxPath);
      if (result?._tag === "Success") {
        setDirect(false);
        return resolveAssetUrl(connection.value.httpBaseUrl, result.value.relativeUrl);
      }
    }
    setDirect(true);
    return access.url;
  });
  const attach =
    context && (draft || onNewChat)
      ? async () => {
          try {
            const target = draft ?? (await onNewChat?.());
            if (target) useComposerDraftStore.getState().addEnvironmentContexts(target, [context]);
          } catch {
            toastManager.add({ type: "error", title: gt`Unable to add to chat` });
          }
        }
      : undefined;
  if (
    !canOperate ||
    (draft &&
      (catalog?.environmentId !== environmentId ||
        catalog.app?.id !== appId ||
        catalog.pages?.server !== "executor"))
  )
    return <FileSurfaceFailure message={gt`Could not open file.`} />;
  const openReport = async () => {
    setLoading(true);
    try {
      const url = await resolveUrl("attachment");
      setReport(await loadReport(url));
    } catch {
      toastManager.add({ type: "error", title: gt`Could not open file.` });
    }
    setLoading(false);
  };
  return (
    <>
      {localDocumentsEnabled &&
        canRead &&
        filePreviewKind({ name }) === "html" &&
        key.split("/").includes("Arbetsdokument") && (
          <div className="flex justify-end p-2">
            <Button
              size="compact"
              variant="outline"
              disabled={loading}
              onClick={() => void openReport()}
            >{gt`Show rendered page`}</Button>
            {report && (
              <Dialog
                open
                onOpenChange={(open) => {
                  if (!open) setReport(null);
                }}
              >
                <DialogPopup className="h-[85dvh] w-[92vw] max-w-5xl">
                  <DialogTitle>{name}</DialogTitle>
                  <HtmlRenderDocument title={name} src={report} className="min-h-0 w-full flex-1" />
                </DialogPopup>
              </Dialog>
            )}
          </div>
        )}
      <AttachmentFilePreview
        name={name}
        mimeType="application/octet-stream"
        origin={gt`Files`}
        sizeBytes={0}
        sourceOnly={filePreviewKind({ name }) === "html"}
        resolveUrl={resolveUrl}
        {...(direct ? { onSave: saveDirect } : {})}
        onAttachFile={attach}
        {...(props.onClose ? { onClose: props.onClose } : {})}
      />
    </>
  );
}

async function loadReport(url: string | null | undefined) {
  if (!url) throw Error();
  const response = await fetch(url, { referrerPolicy: "no-referrer", redirect: "error" });
  if (!response.ok || Number(response.headers.get("content-length")) > 26 * 1024 * 1024)
    throw Error();
  const body = await response.text();
  if (body.length > 26 * 1024 * 1024) throw Error();
  const { htmlSource } = await import("./localDocuments/NativePreview");
  return "data:text/html;charset=utf-8," + encodeURIComponent(htmlSource(body, "[]"));
}
