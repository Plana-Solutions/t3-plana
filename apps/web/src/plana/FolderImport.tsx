import { planaUploadPathStatus, type EnvironmentId } from "@t3tools/contracts";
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
import { Fragment, useRef, useState, type DragEvent, type ReactNode } from "react";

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
import type { ControlPlaneConnection } from "./companyPolicy.logic";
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
    readonly allowFolders?: boolean;
    readonly maxFiles?: number;
    readonly onAdded?: (path: string, size: number) => void;
    readonly form?: {
      fields: ReactNode;
      label: string;
      disabled: boolean;
      submit: (signal: AbortSignal) => Promise<boolean>;
    };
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

const encoder = new TextEncoder();
const uploadKey = (orgId: string, path: string) => "orgs/" + orgId + "/files/" + path;
const fitsUploadKey = (orgId: string, path: string) =>
  encoder.encode(uploadKey(orgId, path)).length <= 1024;

function prepareFolder(
  orgId: string,
  selection: readonly PickedFile[],
  destination: Props["destination"],
) {
  const folder = destination?.folder;
  const files: { file: File; path: string; uploadId?: string }[] = [];
  const omitted: string[] = [];
  const paths = new Set<string>();
  for (const { file, relativePath } of selection) {
    const path = (folder ? folder + "/" + relativePath : relativePath).normalize("NFC");
    const selectedPath = relativePath.normalize("NFC");
    const status = planaUploadPathStatus(path);
    if (status === "skip") continue;
    if (
      (folder && file.name.includes("/")) ||
      file.size > 100_000_000 ||
      status === "invalid" ||
      !fitsUploadKey(orgId, path)
    ) {
      omitted.push(selectedPath);
    } else {
      if (paths.has(path)) continue;
      paths.add(path);
      files.push({
        file,
        path: selectedPath,
        ...(destination?.form ? { uploadId: randomUUID() } : {}),
      });
    }
  }
  return { files, omitted };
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

export async function uploadFolder(
  { apiUrl, orgId, getBearerToken }: ControlPlaneConnection,
  files: ReturnType<typeof prepareFolder>["files"],
  { added, skipped }: Progress,
  signal: AbortSignal,
  onProgress: (progress: Progress) => void,
  onAdded?: (item: { file: File; path: string }) => void,
) {
  try {
    let token = await getBearerToken();
    const url = new URL(`/v1/orgs/${encodeURIComponent(orgId)}/files`, apiUrl);
    for (const { file, path, uploadId } of files.slice(added + skipped)) {
      if (!token) return 401;
      url.searchParams.set("path", path);
      if (uploadId) url.searchParams.set("uploadId", uploadId);
      else url.searchParams.delete("uploadId");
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
      else if (response.status === 201) {
        added++;
        onAdded?.({ file, path });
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
      connection={{ apiUrl: props.apiUrl, orgId: organization.id, getBearerToken: getPlanaToken }}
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
    readonly connection: ControlPlaneConnection;
  },
) {
  const gt = useGT();
  const destination = props.destination;
  const folder = destination?.folder;
  const form = destination?.form;
  const allowFolders = destination?.allowFolders ?? !!destination?.afterCreate;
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
  const [progress, setProgress] = useState<Progress>({ added: 0, skipped: 0 });
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [failure, setFailure] = useState<number | null>(null);
  const uncertain = useRef(new Set<string>());
  const files = selection?.files ?? [];
  const overLimit = destination?.maxFiles !== undefined && files.length > destination.maxFiles;
  const done = progress.added + progress.skipped;
  const remove = (path: string) => {
    const remaining = files.filter((item, index) => {
      if (index < done) return true;
      const name = item.path;
      return path && (path.endsWith("/") ? !name.startsWith(path) : name !== path);
    });
    setSelection(path ? { files: remaining, omitted: selection?.omitted ?? [] } : null);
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
  const start = async () => {
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(true);
    setFailure(null);
    const uploads = folder
      ? files.map((item) => ({ ...item, path: (folder + "/" + item.path).normalize("NFC") }))
      : files;
    const addedFiles: Array<{ file: File; key: string }> = [];
    let completed = done;
    const result =
      files.length > done
        ? await uploadFolder(
            props.connection,
            uploads,
            progress,
            signal,
            (next) => {
              completed = next.added + next.skipped;
              setProgress(next);
            },
            ({ file, path }) => {
              if (destination?.onAdded) destination.onAdded(path, file.size);
              else addedFiles.push({ file, key: uploadKey(props.connection.orgId, path) });
            },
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
      mcpAppPages.applyPagesChanged(
        appAtomRegistry,
        props.environmentId,
        { app: props.app },
        !destination?.afterCreate || signal.aborted,
      );
    }
    if (signal.aborted) return;
    const saved = typeof result !== "number" && form && (await form.submit(signal));
    if (signal.aborted) return;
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
    if (form) {
      if (!saved) return;
      mcpAppPages.applyPagesChanged(appAtomRegistry, props.environmentId, { app: props.app });
    } else {
      const { added, skipped } = result;
      toastManager.add({
        type: "success",
        title: gt`Uploaded ${{ added }} files. Skipped ${{ skipped }} existing files.`,
      });
    }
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
    const batch = prepareFolder(props.connection.orgId, picks, destination);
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
      setSelection(batch);
      return;
    }
    setSelection((previous) => {
      if (!previous) return batch;
      const paths = new Set(previous.files.map(({ path }) => path));
      return {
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
      !allowFolders &&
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
          if (!open && !(form && busy)) close();
        }}
      >
        <DialogPopup
          showCloseButton={!form || !busy}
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
            {form && (
              <fieldset disabled={busy} className="mb-4 min-w-0">
                {form.fields}
              </fieldset>
            )}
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
                ) : allowFolders ? (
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
                  {allowFolders && (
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
            {overLimit && (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {files.length} / {destination.maxFiles} <T>Files</T>
              </p>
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
            <Button variant="outline" disabled={!!form && busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            {(!!form || files.length > 0) && retryable && (
              <Button
                disabled={busy || reading || overLimit || form?.disabled}
                onClick={() => {
                  if (active.current) return;
                  const completion = start();
                  destination?.afterCreate?.(completion);
                }}
              >
                {form ? (
                  busy ? (
                    done < files.length ? (
                      gt`Uploading…`
                    ) : (
                      gt`Creating case…`
                    )
                  ) : (
                    form.label
                  )
                ) : failure !== null ? (
                  gt`Retry`
                ) : busy ? (
                  gt`Uploading…`
                ) : destination ? (
                  gt`Upload`
                ) : (
                  <T>Upload folder</T>
                )}
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
