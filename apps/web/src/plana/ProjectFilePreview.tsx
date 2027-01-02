import { readBoundedDocument } from "../components/files/readBoundedDocument";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { filePreviewKind, isWorkspacePreviewEntryPath } from "@t3tools/shared/filePreview";
import { SANDBOX_FILES_ROOT } from "@t3tools/shared/sandboxOutputs";
import { useGT } from "gt-react";
import { useState } from "react";

import { resolveAssetUrl } from "../assets/assetUrls";
import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import { FileSurfaceFailure } from "../components/files/fileSurfaceChrome";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore, type ComposerThreadTarget } from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { mcpAppEnvironment } from "../state/mcpApps";
import { useAtomCommand } from "../state/use-atom-command";
import { assetEnvironment } from "../state/assets";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { decodeProjectFileAccess, type ProjectFileTarget } from "./projectSidebar.logic";

const createUrlOptions = {
  refresh: true,
  reportFailure: false,
} as const;

export default function ProjectFilePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly file: ProjectFileTarget;
  readonly onNewChat?: (() => Promise<ComposerThreadTarget | undefined>) | undefined;
  readonly onClose?: () => void;
}) {
  const { environmentId, file, onNewChat } = props;
  const { appId, desk, caseKey, key, name } = file;
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const connection = usePreparedConnection(environmentId);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, createUrlOptions);
  const [context, setContext] = useState<ReturnType<typeof mcpAppResourceContextRecord> | null>(
    null,
  );
  const pageTool = `${appId}.show_case`;
  const [direct, setDirect] = useState(false);
  const callTool = useAtomCommand(mcpAppEnvironment.callTool, { reportFailure: false });
  const sign = async () => {
    const result = await callTool({
      environmentId,
      input: {
        pageTool,
        readOnlyName: `${appId}.page.files.presign`,
        arguments: { desk, caseKey, key },
      },
    });
    const access =
      result._tag === "Success" &&
      !result.value.isError &&
      decodeProjectFileAccess(result.value.structuredContent, file);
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
  const resolveUrl = useStableCallback(async (disposition?: "attachment") => {
    const render = html && !disposition;
    if (render) disposition = "attachment";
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
      const result = await createUrl({
        environmentId,
        input: {
          resource: {
            _tag: "draft-workspace-file",
            cwd: SANDBOX_FILES_ROOT,
            path: sandboxPath,
            ...(disposition || !isWorkspacePreviewEntryPath(sandboxPath)
              ? { disposition: "attachment" as const }
              : {}),
          },
        },
      });
      if (result._tag === "Success") {
        setDirect(false);
        const url = resolveAssetUrl(connection.value.httpBaseUrl, result.value.relativeUrl);
        return render && url ? loadReport(url) : url;
      }
    }
    setDirect(true);
    return render ? loadReport(access.url) : access.url;
  });
  const attach =
    context && onNewChat
      ? async () => {
          try {
            const target = await onNewChat();
            if (target) useComposerDraftStore.getState().addEnvironmentContexts(target, [context]);
          } catch {
            toastManager.add({ type: "error", title: gt`Unable to add to chat` });
          }
        }
      : undefined;
  if (!canOperate) return <FileSurfaceFailure message={gt`Could not open file.`} />;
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
  const bytes = await readBoundedDocument(url, AbortSignal.timeout(60000), 26 * 1024 * 1024);
  const policy = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'">`;
  return (
    "data:text/html;charset=utf-8," + encodeURIComponent(policy + new TextDecoder().decode(bytes))
  );
}
