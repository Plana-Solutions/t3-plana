import { isTemporaryPlanaUpload, type EnvironmentId } from "@t3tools/contracts";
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
import { randomUUID } from "../lib/utils";
import { resolvePolicyApiUrl } from "./policyApiUrl";
import { categorizeUploads } from "./categorizeUploads";
import { categorizeFiles } from "./projectSidebarState";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly app: string;
  readonly header?: boolean | undefined;
  readonly destination?: {
    readonly folder: string;
    readonly allowFolders?: boolean;
    readonly title: string;
    readonly form?: {
      fields: ReactNode;
      label: string;
      disabled: boolean;
      prepare: () => Promise<boolean>;
      submit: (signal: AbortSignal, folder: string | undefined) => Promise<boolean>;
    };
    readonly close: () => void;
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
const fitsUploadKey = (orgId: string, path: string) =>
  encoder.encode("orgs/" + orgId + "/files/" + path).length <= 1024;

function prepareFolder(
  orgId: string,
  selection: readonly PickedFile[],
  folder?: string,
  relative = false,
) {
  const files: { file: File; path: string }[] = [];
  const omitted: string[] = [];
  const paths = new Set<string>();
  for (const { file, relativePath } of selection) {
    const path = (folder ? folder + "/" + relativePath : relativePath).normalize("NFC");
    const selectedPath = relative ? relativePath.normalize("NFC") : path;
    const parts = path.split("/");
    if (!path || isTemporaryPlanaUpload(path) || parts.some((part) => part.startsWith(".")))
      continue;
    if (
      (folder && file.name.includes("/")) ||
      file.size > 100_000_000 ||
      parts.includes("") ||
      /[\\\p{Cc}]/u.test(path) ||
      !fitsUploadKey(orgId, path)
    ) {
      omitted.push(selectedPath);
    } else {
      if (paths.has(path)) continue;
      paths.add(path);
      files.push({ file, path: selectedPath });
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
  const form = destination?.form;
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
  const [uploadFolderName, setUploadFolderName] = useState<string>();
  const [suffix, setSuffix] = useState(() => (form ? randomUUID().slice(0, 12) : ""));
  const uncertain = useRef<File | undefined>(undefined);
  const folder =
    uploadFolderName ?? (form ? destination?.folder + " - " + suffix : destination?.folder);
  const files = selection?.files ?? [];
  const done = progress.added + progress.skipped;
  const displayPath = (path: string) =>
    destination && !form ? path.slice(destination.folder.length + 1) : path;
  const remove = (path: string) => {
    const remaining = files.filter((item, index) => {
      if (index < done) return true;
      const name = displayPath(item.path);
      return path && (path.endsWith("/") ? !name.startsWith(path) : name !== path);
    });
    // A lost response can leave the old bytes at this path. A replacement needs a fresh folder.
    if (uncertain.current && !remaining.some((item) => item.file === uncertain.current)) {
      uncertain.current = undefined;
      setSuffix(randomUUID().slice(0, 12));
      setUploadFolderName(undefined);
      setProgress({ added: 0, skipped: 0 });
    } else if (!remaining.length) setUploadFolderName(undefined);
    setSelection(path ? { files: remaining, omitted: selection?.omitted ?? [] } : null);
    setFailure(null);
  };
  const retryable =
    !!form ||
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
  const start = async () => {
    if (active.current || (!files.length && !form) || form?.disabled || reading) return;
    const uploads =
      form && folder ? files.map(({ file, path }) => ({ file, path: folder + "/" + path })) : files;
    const invalid =
      form && uploads.find(({ path }) => !fitsUploadKey(props.connection.orgId, path));
    if (invalid) {
      toastManager.add({
        type: "error",
        title: gt`Skipped because of size (over 100 MB) or invalid path`,
        description: invalid.path,
      });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setFailure(null);
    if (form && !(await form.prepare())) {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
      return;
    }
    if (controller.signal.aborted) return;
    const addedFiles: Array<{ file: File; path: string }> = [];
    let completed = done;
    const result =
      files.length > done
        ? await uploadFolder(
            props.connection,
            uploads,
            progress,
            controller.signal,
            (next) => {
              completed = next.added + next.skipped;
              uncertain.current = undefined;
              if (form) setUploadFolderName(folder);
              setProgress(next);
            },
            (item) => addedFiles.push(item),
          )
        : progress;
    if (addedFiles.length) {
      void categorizeUploads(props.connection.orgId, addedFiles, (items) =>
        categorizeFiles(appAtomRegistry, props.environmentId, props.app, items),
      ).then((failed) => {
        if (failed) {
          toastManager.add({
            type: "warning",
            title: gt`Some uploaded files could not be categorized. You can still find them by name.`,
          });
        }
      });
    }
    if (files.length > done)
      mcpAppPages.applyPagesChanged(appAtomRegistry, props.environmentId, { app: props.app });
    if (controller.signal.aborted) return;
    // The form owns a fresh folder. Retrying a completed PUT can return 409.
    const uploaded = typeof result !== "number";
    const saved =
      uploaded &&
      (!form || (await form.submit(controller.signal, files.length ? folder : undefined)));
    if (controller.signal.aborted) return;
    active.current = null;
    setBusy(false);
    if (!uploaded) {
      // The upload proxy returns 502 if storage loses the response after writing.
      if (form && (result === 0 || result === 502 || result === 504)) {
        setUploadFolderName(folder);
        uncertain.current = uploads[completed]?.file;
      }
      setFailure(result);
      return;
    }
    if (!saved) return;
    if (!form) {
      const { added, skipped } = result;
      toastManager.add({
        type: "success",
        title: gt`Uploaded ${{ added }} files. Skipped ${{ skipped }} existing files.`,
      });
    }
    setSelection(null);
    if (!form) destination?.close();
  };
  const choose = (selected: readonly PickedFile[]) => {
    if (busy) return;
    const batch = prepareFolder(props.connection.orgId, selected, folder, !!form);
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
      !destination.allowFolders &&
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
            <DialogTitle>{destination ? destination.title : <T>Upload folder</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {form && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void start();
                }}
              >
                <fieldset disabled={busy} className="mb-4 min-w-0">
                  {form.fields}
                </fieldset>
              </form>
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
                ) : destination.allowFolders ? (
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
                  {destination.allowFolders && (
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
                      path: displayPath(path),
                      completed: index < done,
                    }))}
                    remove={busy || reading ? undefined : remove}
                  />
                </div>
              </div>
            )}
            {uploadFolderName && (
              <p className="mt-2 break-all text-xs text-muted-foreground">
                {gt`Shared files`} / {uploadFolderName}
              </p>
            )}
            {selection && selection.omitted.length > 0 && (
              <div className="mt-3 text-sm">
                <p>{gt`Skipped because of size (over 100 MB) or invalid path`}</p>
                <ul className="max-h-32 overflow-auto break-all text-muted-foreground">
                  {selection.omitted.map((name) => (
                    <li key={name}>{displayPath(name)}</li>
                  ))}
                </ul>
              </div>
            )}
            {files.length > 0 && (busy || failure !== null) && (
              <div
                role="status"
                className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"
              >
                <span className="truncate">{displayPath(files[done]?.path ?? "")}</span>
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
            <Button
              variant="outline"
              disabled={!!form && busy && done === files.length}
              onClick={close}
            >
              <T>Cancel</T>
            </Button>
            {(!!form || files.length > 0) && retryable && (
              <Button disabled={busy || reading || form?.disabled} onClick={() => void start()}>
                {form ? (
                  busy ? (
                    done < files.length ? (
                      gt`Uploading…`
                    ) : (
                      gt`Creating…`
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
