import { useNavigate } from "@tanstack/react-router";
import {
  isHiddenPlanaUploadPath,
  isTemporaryPlanaUpload,
  isValidPlanaUploadPath,
  orgFilesPath,
  PLANA_UPLOAD_MAX_BYTES,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Checkbox } from "../components/ui/checkbox";
import { useFolderIntakeAvailable } from "./projectSidebarState";
import { newFolderReview, useFolderReview } from "./useFolderReview";

import { T, Var, useGT } from "gt-react";
import {
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  FolderUpIcon,
  LockKeyholeIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useRef, useState, type DragEvent } from "react";

import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { formatBytes } from "../lib/formatBytes";
import { randomUUID } from "../lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../components/ui/tooltip";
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
import { categorizeUploads } from "./categorizeUploads";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly app: string;
  readonly header?: boolean | undefined;
  readonly destination?: {
    readonly title: string;
    readonly close: () => void;
    readonly afterCreate?: ((completion: Promise<void>) => void) | undefined;
    readonly folder: string;
  };
}

interface PickedFile {
  file: File;
  relativePath: string;
}

async function readEntry(
  entry: FileSystemEntry,
  prefix: string,
  files: PickedFile[],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (entry.name.startsWith(".")) return;
  const relativePath = prefix + entry.name;
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    files.push({ file, relativePath });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  while (true) {
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (!entries.length) return;
    for (const child of entries) await readEntry(child, relativePath + "/", files, signal);
  }
}

const uploadKey = (orgId: string, path: string) => "orgs/" + orgId + "/files/" + path;
function prepareFolder(orgId: string, selection: readonly PickedFile[], folder?: string) {
  const files: { file: File; path: string }[] = [];
  const omitted: string[] = [];
  const paths = new Set<string>();
  for (const { file, relativePath } of selection) {
    const path = (folder ? folder + "/" + relativePath : relativePath).normalize("NFC");
    const selectedPath = relativePath.normalize("NFC");
    if (!path || isTemporaryPlanaUpload(path) || isHiddenPlanaUploadPath(path)) continue;
    if (
      (folder && file.name.includes("/")) ||
      file.size > PLANA_UPLOAD_MAX_BYTES ||
      !isValidPlanaUploadPath(orgId, path)
    ) {
      omitted.push(selectedPath);
    } else {
      if (paths.has(path)) continue;
      paths.add(path);
      files.push({ file, path: selectedPath });
    }
  }
  const oversized =
    !folder &&
    new TextEncoder().encode(JSON.stringify(files.map(({ path }) => path))).length > 512 * 1024;
  return { files, omitted, oversized, review: folder || oversized ? null : newFolderReview() };
}

type UploadFiles = Array<{ file: File; path: string; completed: boolean }>;

function UploadList({
  files,
  prefix = "",
  remove,
}: {
  files: UploadFiles;
  prefix?: string;
  remove: ((path: string) => void) | undefined;
}) {
  const gt = useGT();
  const groups = new Map<string, UploadFiles>();
  for (const item of files) {
    const slash = item.path.indexOf("/", prefix.length);
    const key = slash < 0 ? item.path : item.path.slice(0, slash + 1);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return (
    <ul>
      {Array.from(groups, ([path, group]) => {
        const folder = path.endsWith("/");
        const name = path.slice(prefix.length, folder ? -1 : undefined);

        const suffix = folder ? undefined : name.match(/(?:[_-]\d+)?\.[^.]+$/)?.index;
        const label = (
          <Tooltip>
            <TooltipTrigger render={<span className="flex min-w-0 flex-1" />}>
              <span className="truncate">{name.slice(0, suffix)}</span>
              {suffix !== undefined && (
                <span className="max-w-1/3 shrink-0 truncate">{name.slice(suffix)}</span>
              )}
            </TooltipTrigger>
            <TooltipPopup variant="path">{path}</TooltipPopup>
          </Tooltip>
        );
        const action = remove && group.every((item) => !item.completed) && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Remove ${{ name: path }}`}
            onClick={() => remove(path)}
          >
            <XIcon />
          </Button>
        );
        return (
          <li key={path}>
            {folder ? (
              <Collapsible>
                <div className="flex items-center gap-2">
                  <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-2 py-2 text-sm font-medium">
                    <ChevronRightIcon className="size-3 shrink-0 group-aria-expanded:rotate-90" />
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                    {label}
                    <span className="ms-auto text-xs text-muted-foreground">{group.length}</span>
                  </CollapsibleTrigger>
                  {action}
                </div>
                <CollapsiblePanel animate={false}>
                  <div className="ps-8">
                    <UploadList files={group} prefix={path} remove={remove} />
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            ) : (
              <div className="flex items-center gap-2 py-1 text-sm">
                <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                {label}
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatBytes(group[0]!.file.size)}
                </span>
                {action}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface Progress {
  readonly added: number;
  readonly skipped: number;
}

async function uploadFolder(
  { orgId, apiUrl }: { orgId: string; apiUrl: string },
  files: ReturnType<typeof prepareFolder>["files"],
  { added, skipped }: Progress,
  signal: AbortSignal,
  onProgress: (progress: Progress) => void,
  onAdded: (item: { file: File; path: string }) => void,
  review?: { paths: Set<string>; retryPath: string | undefined },
) {
  if (added + skipped === files.length) return { added, skipped };
  try {
    let token = await getPlanaToken();
    const url = new URL(orgFilesPath(encodeURIComponent(orgId)), apiUrl);
    for (const { file, path } of files.slice(added + skipped)) {
      if (!token) return 401;
      url.searchParams.set("path", path);
      // Raw fetch, not PolicyHttpApi: HttpApiClient's binary payload buffers a
      // Uint8Array, while a File body streams uploads of up to 100 MB.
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
        token = await getPlanaToken();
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
        onAdded({ file, path });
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
  const gt = useGT();
  const { data: organization, isPending } = authClient.useActiveOrganization();
  const destination = props.destination;
  if (!organization && !isPending && destination) {
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) destination.close();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Sign in again`}</DialogTitle>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={destination.close}>
              <T>Cancel</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }
  return organization ? (
    <FolderPicker
      key={JSON.stringify([props.environmentId, organization.id, props.app])}
      environmentId={props.environmentId}
      app={props.app}
      header={props.header}
      {...(props.destination && { destination: props.destination })}
      organizationName={organization.name}
      apiUrl={props.apiUrl}
      orgId={organization.id}
    />
  ) : null;
}

async function readDrop(sources: (File | FileSystemEntry | null)[], signal: AbortSignal) {
  const picked: PickedFile[] = [];
  for (const source of sources) {
    if (!source) throw new Error("Unreadable file");
    if (source instanceof File) picked.push({ file: source, relativePath: source.name });
    else await readEntry(source, "", picked, signal);
  }
  return picked;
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
  const folder = destination?.folder;
  const folderPicker = useRef<HTMLInputElement>(null);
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
  const [uncertainReview, setUncertain] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress>({ added: 0, skipped: 0 });
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [failure, setFailure] = useState<number | null>(null);
  const uncertain = useRef(new Set<string>());
  const files = selection?.files ?? [];
  const done = progress.added + progress.skipped;
  const remove = (path: string) => {
    const remaining = files.filter((item, index) => {
      if (index < done) return true;
      const name = item.path;
      return path && (path.endsWith("/") ? !name.startsWith(path) : name !== path);
    });
    setSelection(path && selection ? { ...selection, files: remaining } : null);
    setFailure(null);
  };
  const retryable =
    failure === null ||
    failure === 0 ||
    failure === 408 ||
    failure === 429 ||
    failure === 401 ||
    failure >= 500;

  const close = () => {
    active.current?.abort();
    active.current = null;
    setBusy(false);
    setSelection(null);
    destination?.close();
  };
  const start = async (includeRetry = false) => {
    if (active.current || !selection || !files.length) return;
    if (uncertainReview && includeRetry) selection.review?.paths.add(uncertainReview);
    setUncertain(null);
    setReviewFailed(false);
    const batch = reviewRequested ? selection.review : null;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(true);
    setFailure(null);
    const uploads = folder
      ? files.map(({ file, path }) => ({ file, path: (folder + "/" + path).normalize("NFC") }))
      : files;
    const addedFiles: Array<{ file: File; key: string }> = [];
    let completed = done;
    const result =
      files.length > done
        ? await uploadFolder(
            props,
            uploads,
            progress,
            signal,
            (next) => {
              completed = next.added + next.skipped;
              setProgress(next);
            },
            ({ file, path }) => addedFiles.push({ file, key: uploadKey(props.orgId, path) }),
            batch
              ? { paths: batch.paths, retryPath: failure !== null ? files[done]?.path : undefined }
              : undefined,
          )
        : progress;
    // Cancel stops subsequent PUTs. Files already committed still need indexing.
    if (addedFiles.length) {
      const failed = await categorizeUploads({
        environmentId: props.environmentId,
        app: props.app,
        uploads: addedFiles,
      });
      if (failed && !signal.aborted) {
        toastManager.add({
          type: "warning",
          title: gt`Some uploaded files could not be categorized. You can still find them by name.`,
        });
      }
      // The creation form does not display files. Refreshing it can interrupt a retry.
      if (destination?.afterCreate && !signal.aborted)
        mcpAppPages.invalidateRows(appAtomRegistry, props.environmentId, props.app);
      else mcpAppPages.applyPagesChanged(appAtomRegistry, props.environmentId, { app: props.app });
    }
    if (signal.aborted) return;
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
      const failed = files[completed];
      if (destination && failed && (result === 0 || result === 408 || result >= 500)) {
        uncertain.current.add(failed.path);
      }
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
  const choose = (selected: readonly PickedFile[]) => {
    if (busy) return;
    // A lost PUT response can leave the original bytes at this path. Only rename
    // a new selection after removal, never the retry of the original file.
    const picks = uncertain.current.size
      ? selected.map((item) => {
          const path = item.relativePath.normalize("NFC");
          if (!uncertain.current.has(path) || files.some((file) => file.path === path)) return item;
          const start = path.lastIndexOf("/") + 1;
          return {
            file: item.file,
            relativePath:
              path.slice(0, start) + randomUUID().slice(0, 12) + "-" + path.slice(start),
          };
        })
      : selected;
    const batch = prepareFolder(props.orgId, picks, folder);
    if (!batch.files.length && !batch.omitted.length) {
      toastManager.add({
        type: "error",
        title: destination
          ? gt`No files found.`
          : gt`Choose a folder with visible files up to 100 MB each.`,
      });
      return;
    }
    setFailure(null);
    if (!destination) {
      setProgress({ added: 0, skipped: 0 });
      setUncertain(null);
      setReviewFailed(false);
      setReviewRequested(false);
      setSelection(batch);
      return;
    }
    setSelection((previous) => {
      if (!previous) return batch;
      const paths = new Set(previous.files.map(({ path }) => path));
      return {
        ...previous,
        files: [...previous.files, ...batch.files.filter(({ path }) => !paths.has(path))],
        omitted: [...new Set([...previous.omitted, ...batch.omitted])],
      };
    });
  };
  const dragOver = (event: DragEvent) => {
    if (!destination || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = busy || reading ? "none" : "copy";
    setDragging(!busy && !reading);
  };
  const drop = async (event: DragEvent) => {
    if (!destination || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    if (active.current) return;
    // The browser revokes access to the drag data store after the synchronous event.
    const sources = Array.from(event.dataTransfer.items)
      .filter((item) => item.kind === "file")
      .map((item) => item.webkitGetAsEntry?.() ?? item.getAsFile());
    if (!sources.length) sources.push(...Array.from(event.dataTransfer.files));
    if (
      !destination.afterCreate &&
      sources.some((source) => source && "isDirectory" in source && source.isDirectory)
    ) {
      toastManager.add({ type: "error", title: gt`Choose files` });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setReading(true);
    const picked = await readDrop(sources, controller.signal).catch(() => null);
    if (active.current !== controller) return;
    active.current = null;
    setReading(false);
    if (controller.signal.aborted) return;
    if (picked) choose(picked);
    else toastManager.add({ type: "error", title: gt`Upload failed` });
  };
  const pick = (input: HTMLInputElement) => {
    choose(
      Array.from(input.files ?? [], (file) => ({
        file,
        relativePath: file.webkitRelativePath || file.name,
      })),
    );
    input.value = "";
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
      onChange={(event) => pick(event.currentTarget)}
    />
  );
  return (
    <>
      {!destination && (
        <Container>
          {input}
          {props.header ? (
            <Button
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() => picker.current?.click()}
            >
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
        <DialogPopup
          onDragEnterCapture={dragOver}
          onDragOverCapture={dragOver}
          onDragLeaveCapture={(event) => {
            if (
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            )
              return;
            setDragging(false);
          }}
          onDropCapture={drop}
        >
          <DialogHeader>
            <DialogTitle>{destination?.title ?? <T>Upload folder</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {!destination && (
              <p className="break-all font-medium">
                {(files[0]?.path ?? selection?.omitted[0])?.split("/")[0]} · {files.length}{" "}
                <T>Files</T>
              </p>
            )}
            {destination && (
              <div
                data-dragging={dragging || undefined}
                className="flex flex-col items-center gap-2 rounded-lg border border-dashed p-4 text-sm data-dragging:border-primary data-dragging:bg-accent"
              >
                {input}
                <UploadIcon className="size-5 text-muted-foreground" />
                {reading ? (
                  <T>Loading…</T>
                ) : destination.afterCreate ? (
                  <T>Drop files or folders here</T>
                ) : (
                  <T>Drop files to attach</T>
                )}
                <div className="flex flex-wrap justify-center gap-2">
                  <Button
                    variant="outline"
                    disabled={busy || reading}
                    onClick={() => picker.current?.click()}
                  >
                    <T>Choose files</T>
                  </Button>
                  {destination.afterCreate && (
                    <>
                      <input
                        type="file"
                        hidden
                        multiple
                        {...{ webkitdirectory: "" }}
                        ref={folderPicker}
                        onChange={(event) => pick(event.currentTarget)}
                      />
                      <Button
                        variant="outline"
                        disabled={busy || reading}
                        onClick={() => folderPicker.current?.click()}
                      >
                        <T>Choose folder</T>
                      </Button>
                    </>
                  )}
                </div>
              </div>
            )}
            {destination && selection && (files.length > 0 || selection.omitted.length > 0) && (
              <div className="mt-4">
                <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    <T>Files</T> ({files.length}) ·{" "}
                    {formatBytes(files.reduce((sum, item) => sum + item.file.size, 0))}
                  </span>
                  {!busy && !reading && done === 0 && (
                    <Button variant="ghost" size="xs" onClick={() => remove("")}>
                      <T>Clear selection</T>
                    </Button>
                  )}
                </div>
                <div className="max-h-64 overflow-auto">
                  <UploadList
                    files={files.map(({ file, path }, index) => ({
                      file,
                      path,
                      completed: index < done,
                    }))}
                    remove={busy || reading ? undefined : remove}
                  />
                </div>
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
            {files.length > 0 && (busy || failure !== null) && (
              <div
                role="status"
                className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"
              >
                <span className="truncate">{files[done]?.path ?? ""}</span>
                <span className="ms-auto shrink-0 tabular-nums">
                  {done} / {files.length}
                </span>
              </div>
            )}
            <div className="mt-4 flex items-start gap-2 text-xs text-muted-foreground">
              <LockKeyholeIcon className="mt-0.5 size-3 shrink-0" />
              <p>
                <T>
                  Everyone in <Var>{props.organizationName}</Var> can read these files. Existing
                  files are skipped.
                </T>
              </p>
            </div>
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
            {uncertainReview && (
              <p role="alert" className="mt-2 break-all text-sm">
                <T>
                  We found <Var>{uncertainReview}</Var> after retrying. It may have been there
                  before this upload. Include it in the review?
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
            {uncertainReview ? (
              <>
                <Button variant="outline" onClick={() => void start()}>{gt`Skip`}</Button>
                <Button onClick={() => void start(true)}>{gt`Include in review`}</Button>
              </>
            ) : (
              files.length > 0 &&
              retryable && (
                <Button
                  disabled={busy || reading}
                  onClick={() => {
                    if (active.current) return;
                    const completion = start();
                    destination?.afterCreate?.(completion);
                  }}
                >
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
