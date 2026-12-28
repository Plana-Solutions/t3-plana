import { useNavigate } from "@tanstack/react-router";
import {
  isHiddenPlanaUploadPath,
  isTemporaryPlanaUpload,
  isValidPlanaUploadPath,
  orgFilesPath,
  PLANA_UPLOAD_MAX_BYTES,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { FolderUpIcon } from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { Checkbox } from "../components/ui/checkbox";
import { useFolderIntakeAvailable } from "./projectSidebarState";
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
  const paths = new Set<string>();
  for (const file of Array.from(selection)) {
    const path = (folder ? folder + "/" + file.name : file.webkitRelativePath).normalize("NFC");
    if (!path || isTemporaryPlanaUpload(path) || isHiddenPlanaUploadPath(path)) continue;
    if (
      (folder && file.name.includes("/")) ||
      file.size > PLANA_UPLOAD_MAX_BYTES ||
      !isValidPlanaUploadPath(orgId, path)
    ) {
      omitted.push(path);
    } else {
      if (paths.has(path)) continue;
      paths.add(path);
      files.push({ file, path });
    }
  }
  const oversized =
    !folder &&
    new TextEncoder().encode(JSON.stringify(files.map(({ path }) => path))).length > 512 * 1024;
  return { files, omitted, oversized, review: folder || oversized ? null : newFolderReview() };
}

type Upload = ReturnType<typeof prepareFolder>["files"][number];

interface Progress {
  readonly added: number;
  readonly skipped: number;
  readonly path?: string | undefined;
  readonly remaining?: Upload[];
}

const retryable = (status: number) =>
  status === 0 || status === 408 || status === 429 || (status >= 500 && status !== 503);

const MAX_CONCURRENT_UPLOADS = 4;
const SMALL_FILE_BYTES = 1_000_000;

// NFC can make a local file and a directory share a name. Keep their writes in selection order.
function conflictsWithBatch(pending: ReadonlySet<Upload>, path: string) {
  for (const upload of pending) {
    if (path.startsWith(upload.path + "/") || upload.path.startsWith(path + "/")) return true;
  }
  return false;
}

async function uploadFolder(
  { orgId, apiUrl }: { orgId: string; apiUrl: string },
  files: Upload[],
  { added, skipped }: Progress,
  signal: AbortSignal,
  onProgress: (progress: Progress) => void,
  onFailure: (status: number) => void,
  review?: { paths: Set<string>; retryPath: string | undefined },
) {
  if (!files.length) return { added, skipped };
  const put = async ({ file, path }: Upload, bearer: string) => {
    try {
      const url = new URL(orgFilesPath(encodeURIComponent(orgId)), apiUrl);
      url.searchParams.set("path", path);
      // A raw File body streams up to 100 MB without buffering a Uint8Array.
      const response = await fetch(url, {
        method: "PUT",
        headers: { authorization: `Bearer ${bearer}` },
        body: file,
        redirect: "error",
        signal,
      });
      return response.status;
    } catch {
      return 0;
    }
  };

  let token = await getPlanaToken().catch(() => undefined);
  let next = 0;
  while (next < files.length && !signal.aborted) {
    // Reviews must pause at an ambiguous write. Large files stream alone.
    const first = files[next++]!;
    const pending = new Set([first]);
    if (!review && first.file.size <= SMALL_FILE_BYTES) {
      while (
        pending.size < MAX_CONCURRENT_UPLOADS &&
        next < files.length &&
        files[next]!.file.size <= SMALL_FILE_BYTES &&
        !conflictsWithBatch(pending, files[next]!.path)
      ) {
        pending.add(files[next++]!);
      }
    }

    const fail = (status: number, path: string) => {
      if (!signal.aborted) {
        onProgress({ added, skipped, path, remaining: [...pending, ...files.slice(next)] });
      }
      return status;
    };
    let refreshed = false;
    while (pending.size && !signal.aborted) {
      const bearer = token;
      if (!bearer) return fail(bearer === undefined ? 0 : 401, pending.values().next().value!.path);
      let uncertain: string | undefined;
      let reported: { status: number; path: string } | undefined;
      const results = await Promise.all(
        Array.from(pending, async (upload) => {
          const status = await put(upload, bearer);
          if (signal.aborted || (status === 401 && !refreshed)) return null;
          if (status === 409) {
            skipped++;
            if (upload.path === review?.retryPath) uncertain = upload.path;
          } else if (status === 201) {
            added++;
            review?.paths.add(upload.path);
          } else {
            const error = { status, path: upload.path };
            // Report the first failure while peers finish. A terminal error takes priority.
            if (
              pending.size > 1 &&
              (!reported || (retryable(reported.status) && !retryable(status)))
            ) {
              reported = error;
              onFailure(status);
              onProgress({ added, skipped, path: upload.path });
            }
            return error;
          }
          pending.delete(upload);
          onProgress({
            added,
            skipped,
            path: reported?.path ?? pending.values().next().value?.path ?? files[next]?.path,
          });
          return null;
        }),
      );
      if (uncertain) return uncertain;
      const failures = results.filter((result) => result !== null);
      const failure = failures.find(({ status }) => !retryable(status)) ?? failures[0];
      if (failure) return fail(failure.status, failure.path);
      if (!pending.size || signal.aborted) break;
      // Only first-time 401s remain. Share one refresh across the batch.
      token = await getPlanaToken().catch(() => undefined);
      refreshed = true;
    }
  }
  return { added, skipped };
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
      {...props}
      organizationName={organization.name}
      orgId={organization.id}
    />
  ) : null;
}

function FolderPicker(
  props: Props & {
    readonly organizationName: string;
    readonly apiUrl: string;
    readonly orgId: string;
  },
) {
  const gt = useGT();
  const destination = props.destination;
  const navigate = useNavigate();
  const review = useFolderReview(props.environmentId, props.app, props.orgId);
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
  const available = useFolderIntakeAvailable(
    props.environmentId,
    selection && !destination ? props.app : null,
  );
  const [reviewRequested, setReviewRequested] = useState(false);
  const [progress, setProgress] = useState<Progress>({ added: 0, skipped: 0 });
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [failure, setFailure] = useState<{ status: number; early: boolean } | null>(null);
  const status = failure?.status;
  const guidance =
    status === 404 || status === 503
      ? gt`File storage is not connected.`
      : status === 401 || status === 403
        ? gt`Sign in again`
        : null;
  const files = selection?.files ?? [];
  const done = progress.added + progress.skipped;

  const close = () => {
    active.current?.abort();
    active.current = null;
    setBusy(false);
    setSelection(null);
    setProgress({ added: 0, skipped: 0 });
    destination?.close();
  };
  const start = useStableCallback(async (includeRetry = false) => {
    if (active.current || !selection || !files.length) return;
    if (uncertain && includeRetry) selection.review?.paths.add(uncertain);
    setUncertain(null);
    setReviewFailed(false);
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setFailure(null);
    const batch = reviewRequested ? selection.review : null;
    const result = await uploadFolder(
      props,
      progress.remaining ?? files.slice(done),
      progress,
      controller.signal,
      setProgress,
      (status) => setFailure({ status, early: true }),
      batch
        ? {
            paths: batch.paths,
            retryPath: failure !== null ? files[done]?.path : undefined,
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
    if (typeof result !== "number" && batch && batch.paths.size > 0) {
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
      setFailure((previous) => ({ status: result, early: previous?.early ?? false }));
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
  });
  const choose = (selected: FileList) => {
    if (busy) return;
    const batch = prepareFolder(props.orgId, selected, destination?.folder);
    if (!batch.files.length && !batch.omitted.length) {
      toastManager.add({
        type: "error",
        title: destination
          ? gt`Choose files`
          : gt`Choose a folder with visible files up to 100 MB each.`,
      });
      return;
    }
    setProgress({ added: 0, skipped: 0, path: batch.files[0]?.path });
    setFailure(null);
    setReviewFailed(false);
    setUncertain(null);
    setReviewRequested(false);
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
            {selection?.review && files.length > 0 && (available || reviewRequested) && (
              <label className="mt-3 flex items-center gap-2 text-sm">
                <Checkbox
                  checked={reviewRequested}
                  disabled={busy || done > 0 || failure !== null}
                  onCheckedChange={setReviewRequested}
                />
                {gt`Review uploaded folder`}
              </label>
            )}
            {available && selection?.oversized && (
              <p role="alert">
                <T>
                  This folder is too large for automatic review. Upload smaller folders for review
                  or continue with file storage only.
                </T>
              </p>
            )}
            {destination && (
              <div
                className="my-4 flex flex-col items-center gap-2 rounded-lg border border-dashed p-6 text-sm data-dragging:border-primary data-dragging:bg-primary/10"
                data-dragging={dragActive ? "" : undefined}
                onDragOver={(event) => {
                  event.preventDefault();
                  const allowed = !busy && event.dataTransfer.types.includes("Files");
                  event.dataTransfer.dropEffect = allowed ? "copy" : "none";
                  setDragActive(allowed);
                }}
                onDragLeave={(event) => {
                  if (
                    event.relatedTarget instanceof Node &&
                    event.currentTarget.contains(event.relatedTarget)
                  )
                    return;
                  setDragActive(false);
                }}
                onDrop={(event) => {
                  setDragActive(false);
                  event.preventDefault();
                  event.stopPropagation();
                  if (busy || !event.dataTransfer.files.length) return;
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
            {files.length > 0 && (busy || done > 0 || failure !== null) && (
              <div className="mt-3 text-muted-foreground text-sm">
                {done} / {files.length}
                {(busy || failure !== null) && <p className="break-all">{progress.path}</p>}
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
            {failure && (
              <p
                role={failure.early ? undefined : "alert"}
                className="mt-2 text-destructive text-sm"
              >
                {failure.early && <span role="alert">{gt`Upload failed`}</span>}
                {!busy && (
                  <>
                    {failure.early && guidance && <br />}
                    {guidance ?? (!failure.early && gt`Upload failed`)}
                    {failure.status > 0 && ` (${failure.status})`}
                  </>
                )}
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
              (failure === null || retryable(failure.status)) && (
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
