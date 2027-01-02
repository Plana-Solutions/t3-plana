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
import { municipalApp, permitDesk } from "@t3tools/shared/planaAssessment";
import { useGT } from "gt-react";
import { useState } from "react";

import { resolveAssetUrl } from "../assets/assetUrls";
import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import { readBoundedDocument } from "../components/files/readBoundedDocument";
import { FileSurfaceFailure } from "../components/files/fileSurfaceChrome";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { findPropertyApp, type ProjectFileTarget } from "./projectSidebar.logic";
import { planaCatalogFor, presignProjectFile } from "./projectSidebarState";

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
  const catalog = useAtomValue(planaCatalogFor(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const connection = usePreparedConnection(environmentId);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, createUrlOptions);
  const [context, setContext] = useState<ReturnType<typeof mcpAppResourceContextRecord> | null>(
    null,
  );
  const pageTool = `${appId}.show_case`;
  const [direct, setDirect] = useState(false);
  const sign = async () => {
    const access = await presignProjectFile(appAtomRegistry, {
      environmentId,
      pageTool,
      name: `${appId}.files.presign`,
      desk,
      caseKey,
      key,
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
  const html = filePreviewKind({ name }) === "html";
  const resolveOriginal = async (disposition?: "attachment") => {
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
    const access = await sign();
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
  };
  const resolveUrl = useStableCallback(async (disposition?: "attachment") => {
    if (!html || disposition) return resolveOriginal(disposition);
    // Never navigate a project frame to untrusted HTML without the report policy.
    const url = await resolveOriginal("attachment");
    if (!url) throw new Error(gt`Could not open file.`);
    return loadReport(url);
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
        !catalog.app ||
        (!(appId === municipalApp && desk === permitDesk && catalog.app.id === appId) &&
          !findPropertyApp(catalog.shown, appId)) ||
        catalog.pages?.server !== "executor"))
  )
    return <FileSurfaceFailure message={gt`Could not open file.`} />;
  return (
    <AttachmentFilePreview
      name={name}
      mimeType="application/octet-stream"
      origin={gt`Files`}
      sizeBytes={0}
      htmlRender={html}
      resolveUrl={resolveUrl}
      {...(direct ? { onSave: saveDirect } : {})}
      onAttachFile={attach}
      {...(props.onClose ? { onClose: props.onClose } : {})}
    />
  );
}

async function loadReport(url: string) {
  const [{ htmlSource }, bytes] = await Promise.all([
    import("./localDocuments/NativePreview"),
    readBoundedDocument(url, AbortSignal.timeout(60_000), 26 * 1024 * 1024),
  ]);
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(htmlSource(new TextDecoder().decode(bytes), "[]"))
  );
}
