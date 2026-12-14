import { isTemporaryPlanaUpload, type EnvironmentId } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { FolderUpIcon } from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import { useStableCallback } from "../hooks/useStableCallback";
import { mcpAppPages } from "../mcpAppPages/state";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { ControlPlaneConnection } from "./companyPolicy.logic";
import { authClient, getPlanaToken } from "../auth/planaAuthClient";
import { resolvePolicyApiUrl } from "./policyApiUrl";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly app: string;
  readonly header?: boolean | undefined;
}

function prepareFolder(orgId: string, selection: FileList) {
  const files: { file: File; path: string }[] = [];
  const omitted: string[] = [];
  const encoder = new TextEncoder();
  const paths = new Set<string>();
  for (const file of Array.from(selection)) {
    const path = file.webkitRelativePath.normalize("NFC");
    const parts = path.split("/");
    if (!path || isTemporaryPlanaUpload(path) || parts.some((part) => part.startsWith(".")))
      continue;
    if (
      file.size > 100_000_000 ||
      parts.includes("") ||
      /[\\\p{Cc}]/u.test(path) ||
      encoder.encode("orgs/" + orgId + "/files/" + path).length > 1024
    ) {
      omitted.push(path);
    } else {
      if (paths.has(path)) continue;
      paths.add(path);
      files.push({ file, path });
    }
  }
  return { files, omitted };
}

interface Progress {
  readonly added: number;
  readonly skipped: number;
}

async function uploadFolder(
  { apiUrl, orgId, getBearerToken }: ControlPlaneConnection,
  files: ReturnType<typeof prepareFolder>["files"],
  { added, skipped }: Progress,
  signal: AbortSignal,
  onProgress: (progress: Progress) => void,
) {
  try {
    let token = await getBearerToken();
    const url = new URL(`/v1/orgs/${encodeURIComponent(orgId)}/files`, apiUrl);
    for (const { file, path } of files.slice(added + skipped)) {
      if (!token) return 401;
      url.searchParams.set("path", path);
      const put = (bearer: string) =>
        fetch(url, {
          method: "PUT",
          headers: { authorization: `Bearer ${bearer}` },
          body: file,
          redirect: "error",
          signal,
        });
      signal.throwIfAborted();
      let response = await put(token);
      if (response.status === 401) {
        token = await getBearerToken();
        if (!token) return 401;
        signal.throwIfAborted();
        response = await put(token);
      }
      if (response.status === 409) skipped++;
      else if (response.status === 201) added++;
      else return response.status;
      if (!signal.aborted) onProgress({ added, skipped });
    }
    return { added, skipped };
  } catch {
    return 0;
  }
}

export function FolderImport(props: Props) {
  const apiUrl = resolvePolicyApiUrl();
  return apiUrl && isPlanaAuthConfigured() ? <MemberImport {...props} apiUrl={apiUrl} /> : null;
}

function MemberImport(props: Props & { readonly apiUrl: string }) {
  const { data: organization } = authClient.useActiveOrganization();
  return organization ? (
    <FolderPicker
      key={JSON.stringify([props.environmentId, organization.id, props.app])}
      environmentId={props.environmentId}
      app={props.app}
      header={props.header}
      organizationName={organization.name}
      connection={{ apiUrl: props.apiUrl, orgId: organization.id, getBearerToken: getPlanaToken }}
    />
  ) : null;
}

function FolderPicker(
  props: Props & {
    readonly organizationName: string;
    readonly connection: ControlPlaneConnection;
  },
) {
  const gt = useGT();
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const attachPicker = useStableCallback((input: HTMLInputElement | null) => {
    picker.current = input;
    return () => {
      picker.current = null;
      active.current?.abort();
    };
  });
  const [selection, setSelection] = useState<ReturnType<typeof prepareFolder> | null>(null);
  const [progress, setProgress] = useState<Progress>({ added: 0, skipped: 0 });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<number | null>(null);
  const files = selection?.files ?? [];
  const done = progress.added + progress.skipped;
  const retryable =
    failure === null ||
    failure === 0 ||
    failure === 408 ||
    failure === 429 ||
    (failure >= 500 && failure !== 503);

  const close = () => {
    active.current?.abort();
    active.current = null;
    setBusy(false);
    setSelection(null);
  };
  const start = async () => {
    if (active.current || !files.length) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setFailure(null);
    const result = await uploadFolder(
      props.connection,
      files,
      progress,
      controller.signal,
      setProgress,
    );
    mcpAppPages.applyPagesChanged(appAtomRegistry, props.environmentId, { app: props.app });
    if (controller.signal.aborted) return;
    active.current = null;
    setBusy(false);
    if (typeof result === "number") {
      setFailure(result);
      return;
    }
    const { added, skipped } = result;
    toastManager.add({
      type: "success",
      title: gt`Uploaded ${{ added }} files. Skipped ${{ skipped }} existing files.`,
    });
    setSelection(null);
  };
  const Container = props.header ? Fragment : SidebarMenuItem;
  const trigger = (
    <>
      <FolderUpIcon className="size-4" />
      <T>Upload folder</T>
    </>
  );
  return (
    <Container>
      <input
        type="file"
        hidden
        multiple
        ref={attachPicker}
        {...{ webkitdirectory: "" }}
        onChange={(event) => {
          const selected = event.currentTarget.files;
          if (!selected) return;
          const folder = prepareFolder(props.connection.orgId, selected);
          event.currentTarget.value = "";
          if (!folder.files.length && !folder.omitted.length) {
            toastManager.add({
              type: "error",
              title: gt`Choose a folder with visible files up to 100 MB each.`,
            });
            return;
          }
          setProgress({ added: 0, skipped: 0 });
          setFailure(null);
          setSelection(folder);
        }}
      />
      {props.header ? (
        <Button size="xs" disabled={busy} onClick={() => picker.current?.click()}>
          {trigger}
        </Button>
      ) : (
        <SidebarMenuButton size="sm" disabled={busy} onClick={() => picker.current?.click()}>
          {trigger}
        </SidebarMenuButton>
      )}
      <Dialog
        open={selection !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Upload folder</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p className="break-all font-medium">
              {(files[0]?.path ?? selection?.omitted[0])?.split("/")[0]}
            </p>
            <p>
              <T>
                Everyone in <Var>{props.organizationName}</Var> can read these files. Existing files
                are skipped.
              </T>
            </p>
            {selection && selection.omitted.length > 0 && (
              <div className="mt-3 text-sm">
                <p>{gt`Skipped because of size (over 100 MB) or invalid path`}</p>
                <ul className="max-h-32 overflow-auto break-all text-muted-foreground">
                  {selection.omitted.map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
              </div>
            )}
            {files.length > 0 && (
              <div className="mt-3 text-muted-foreground text-sm">
                {done} / {files.length}
                {(busy || failure !== null) && <p className="break-all">{files[done]?.path}</p>}
              </div>
            )}
            {failure !== null && (
              <p role="alert" className="mt-2 text-destructive text-sm">
                {failure === 404 || failure === 503
                  ? gt`File storage is not connected.`
                  : failure === 401 || failure === 403
                    ? gt`Sign in again`
                    : gt`Upload failed`}
                {failure > 0 && ` (${failure})`}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            {files.length > 0 && retryable && (
              <Button disabled={busy} onClick={() => void start()}>
                {failure !== null ? gt`Retry` : busy ? gt`Uploading…` : <T>Upload folder</T>}
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </Container>
  );
}
