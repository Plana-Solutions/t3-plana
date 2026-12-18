import { useNavigate } from "@tanstack/react-router";
import { isTemporaryPlanaUpload, type EnvironmentId } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { FolderUpIcon } from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { Checkbox } from "../components/ui/checkbox";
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

import { newFolderReview, useFolderReview } from "./useFolderReview";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly app: string;
  readonly header?: boolean | undefined;
  readonly destination?: {
    readonly folder: string;
    readonly title: string;
    readonly close: () => void;
  };
}

function prepareFolder(orgId: string, selection: FileList, folder?: string) {
  const files: { file: File; path: string }[] = [];
  const omitted: string[] = [];
  const encoder = new TextEncoder();
  const paths = new Set<string>();
  for (const file of Array.from(selection)) {
    const path = (folder ? folder + "/" + file.name : file.webkitRelativePath).normalize("NFC");
    const parts = path.split("/");
    if (!path || isTemporaryPlanaUpload(path) || parts.some((part) => part.startsWith(".")))
      continue;
    if (
      (folder && file.name.includes("/")) ||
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
  const oversized =
    !folder && encoder.encode(JSON.stringify(files.map(({ path }) => path))).length > 512 * 1024;
  return { files, omitted, oversized, review: folder || oversized ? null : newFolderReview() };
}

interface Progress {
  readonly added: number;
  readonly skipped: number;
}

export async function uploadFolder(
  { apiUrl, orgId, getBearerToken }: ControlPlaneConnection,
  files: ReturnType<typeof prepareFolder>["files"],
  { added, skipped }: Progress,
  signal: AbortSignal,
  onProgress: (progress: Progress) => void,
  review?: { paths: Set<string>; retryPath: string | undefined },
) {
  if (added + skipped === files.length) return { added, skipped };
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
      if (response.status === 409) {
        skipped++;
        if (path === review?.retryPath) {
          if (!signal.aborted) onProgress({ added, skipped });
          return path;
        }
      } else if (response.status === 201) {
        added++;
        review?.paths.add(path);
      } else return response.status;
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
      {...(props.destination && { destination: props.destination })}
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
  const destination = props.destination;
  const navigate = useNavigate();
  const [includeExisting, setIncludeExisting] = useState(false);
  const review = useFolderReview(props.environmentId, props.app, props.connection.orgId);
  const [reviewFailed, setReviewFailed] = useState(false);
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
  const [uncertain, setUncertain] = useState<string | null>(null);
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
    destination?.close();
  };
  const start = async (includeRetry = false) => {
    if (active.current || !selection || !files.length) return;
    if (uncertain && includeRetry) selection.review?.paths.add(uncertain);
    setUncertain(null);
    setReviewFailed(false);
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
      selection.review
        ? {
            paths: selection.review.paths,
            retryPath: failure !== null && !includeExisting ? files[done]?.path : undefined,
          }
        : undefined,
    );
    mcpAppPages.applyPagesChanged(appAtomRegistry, props.environmentId, { app: props.app });
    if (controller.signal.aborted) return;
    if (typeof result === "string") {
      setUncertain(result);
      active.current = null;
      setBusy(false);
      return;
    }
    const batch = selection.review;
    if (typeof result !== "number" && batch && (batch.paths.size > 0 || includeExisting)) {
      if (includeExisting) for (const { path } of files) batch.paths.add(path);
      const accepted = await review(batch, controller.signal).catch(() => false);
      if (controller.signal.aborted) return;
      if (!accepted) {
        setReviewFailed(true);
        active.current = null;
        setBusy(false);
        return;
      }
    }
    active.current = null;
    setBusy(false);
    if (typeof result === "number") {
      setFailure(result);
      return;
    }
    const { added, skipped } = result;
    toastManager.add({
      type: "success",
      ...(batch &&
        batch.paths.size > 0 && {
          actionProps: {
            children: gt`Open thread`,
            onClick: () =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId: props.environmentId, threadId: batch.threadId },
              }),
          },
        }),
      title: gt`Uploaded ${{ added }} files. Skipped ${{ skipped }} existing files.`,
    });
    setSelection(null);
    destination?.close();
  };
  const choose = (selected: FileList) => {
    if (busy) return;
    const batch = prepareFolder(props.connection.orgId, selected, destination?.folder);
    if (!batch.files.length && !batch.omitted.length) {
      toastManager.add({
        type: "error",
        title: destination
          ? gt`Choose files`
          : gt`Choose a folder with visible files up to 100 MB each.`,
      });
      return;
    }
    setProgress({ added: 0, skipped: 0 });
    setFailure(null);
    setReviewFailed(false);
    setUncertain(null);
    setIncludeExisting(false);
    setSelection(batch);
  };
  const Container = props.header ? Fragment : SidebarMenuItem;
  const trigger = (
    <>
      <FolderUpIcon className="size-4" />
      <T>Upload folder</T>
    </>
  );
  const input = (
    <input
      type="file"
      hidden
      multiple
      ref={attachPicker}
      {...(destination ? {} : { webkitdirectory: "" })}
      onChange={(event) => {
        if (event.currentTarget.files) choose(event.currentTarget.files);
        event.currentTarget.value = "";
      }}
    />
  );
  return (
    <>
      {!destination && (
        <Container>
          {input}
          {props.header ? (
            <Button size="xs" disabled={busy} onClick={() => picker.current?.click()}>
              {trigger}
            </Button>
          ) : (
            <SidebarMenuButton size="sm" disabled={busy} onClick={() => picker.current?.click()}>
              {trigger}
            </SidebarMenuButton>
          )}
        </Container>
      )}
      <Dialog
        open={!!destination || selection !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{destination ? destination.title : <T>Upload folder</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p className="break-all font-medium">
              {destination?.folder ?? (files[0]?.path ?? selection?.omitted[0])?.split("/")[0]}
            </p>
            <p>
              <T>
                Everyone in <Var>{props.organizationName}</Var> can read these files. Existing files
                are skipped.
              </T>
            </p>
            {selection?.oversized && (
              <p role="alert">
                <T>
                  This folder is too large for automatic review. Upload smaller folders for review
                  or continue with file storage only.
                </T>
              </p>
            )}
            {selection?.review && (
              <>
                <p>
                  <T>
                    Plana will review new files in a private chat and ask before changing records.
                  </T>
                </p>
                <label className="mt-2 flex items-center gap-2">
                  <Checkbox
                    checked={includeExisting}
                    disabled={busy || reviewFailed || uncertain !== null}
                    onCheckedChange={setIncludeExisting}
                  />
                  <T>Also review existing files at the selected paths</T>
                </label>
              </>
            )}
            {destination && (
              <div
                className="my-4 flex flex-col items-center gap-2 rounded-lg border border-dashed p-6 text-sm"
                onDragOver={(event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = busy ? "none" : "copy";
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (
                    Array.from(event.dataTransfer.items).some(
                      (item) => item.webkitGetAsEntry?.()?.isDirectory,
                    )
                  ) {
                    toastManager.add({ type: "error", title: gt`Choose files` });
                    return;
                  }
                  choose(event.dataTransfer.files);
                }}
              >
                {input}
                <Button variant="outline" disabled={busy} onClick={() => picker.current?.click()}>
                  <T>Choose files</T>
                </Button>
                <T>Drop files to attach</T>

                <ul className="max-h-32 overflow-auto break-all">
                  {files.map(({ path }) => (
                    <li key={path}>{path.split("/").pop()}</li>
                  ))}
                </ul>
              </div>
            )}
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
            {uncertain && (
              <p role="alert" className="mt-2 break-all text-sm">
                <T>
                  We found <Var>{uncertain}</Var> after retrying. It may have been there before this
                  upload. Include it in the review?
                </T>
              </p>
            )}
            {reviewFailed && (
              <p role="alert" className="mt-2 text-destructive text-sm">
                <T>Could not confirm the review. Retry without uploading again.</T>
              </p>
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
            {uncertain ? (
              <>
                <Button variant="outline" onClick={() => void start()}>{gt`Skip`}</Button>
                <Button onClick={() => void start(true)}>{gt`Include in review`}</Button>
              </>
            ) : (
              files.length > 0 &&
              retryable && (
                <Button disabled={busy} onClick={() => void start()}>
                  {failure !== null || reviewFailed ? (
                    gt`Retry`
                  ) : busy ? (
                    gt`Uploading…`
                  ) : destination ? (
                    gt`Upload`
                  ) : (
                    <T>Upload folder</T>
                  )}
                </Button>
              )
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
