import "../pageLayout.css";
import { SidebarMenu } from "~/components/ui/sidebar";
import { useGT, msg } from "gt-react";
import { m } from "~/i18n/messages";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { groupBy } from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { readCachedSidebarTool, sidebarCacheKey } from "../sidebarCache";
import { authClient } from "~/auth/planaAuthClient";
import { planaCatalog } from "../projectSidebarState";
import { OPEN_PROJECTS } from "../projectChat";
import { decodeProperties, decodeProjectCases } from "../projectSidebar.logic";
import { DocumentLibraryButton } from "./LocalDocumentsButton";
import { ShareRevision } from "./ShareRevision";
import { useState } from "react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  FileTextIcon,
  ChartColumnIcon,
  PencilIcon,
  DownloadIcon,
  HistoryIcon,
  BookmarkIcon,
  PlusIcon,
  Undo2Icon,
} from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "~/components/ui/select";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { NativePreview, exportBody } from "./NativePreview";
import {
  projectLink,
  projectLabel,
  emptyDraft,
  documents,
  type DocumentProject,
  type Draft,
  type Entry,
  type Part,
  partKey,
} from "./files";

function download(part: Part) {
  const url = URL.createObjectURL(
    new Blob([exportBody(part)], { type: "application/octet-stream" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = part.title + "." + part.type;
  a.click();
  URL.revokeObjectURL(url);
}
const errorText = (e: unknown) =>
  e instanceof Error ? e.message : m(msg("Something went wrong."));
const libraryIndex = Atom.family((scope: string) =>
  Atom.make(Effect.promise(() => documents(scope).library())).pipe(
    Atom.withLabel(`plana:local-library:${scope}`),
  ),
);
type Choice = { id: string; title: string; folder?: string };
function Links({
  choices,
  draft,
  change,
}: {
  choices: Choice[];
  draft: Draft;
  change: (v: Draft) => void;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {choices.map(({ id: l, title }) => (
        <label key={l} className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={draft.links.includes(l)}
            onCheckedChange={(v) =>
              change({
                ...draft,
                links: v ? [...draft.links, l] : draft.links.filter((k) => k !== l),
              })
            }
          />
          {title}
        </label>
      ))}
    </div>
  );
}

export function LocalLibrary({
  onDirty,
  example,
  scope = "example",
  choices: available = [],
  initialProject = "",
  share,
  close,
}: {
  onDirty?: (dirty: boolean) => void;
  example?: Draft;
  scope?: string;
  choices?: Choice[];
  initialProject?: string;
  share?:
    | { org: { name: string; id: string }; environmentId: EnvironmentId; app: string }
    | undefined;
  close?: () => void;
}) {
  const [{ saveDocument, getDocument }] = useState(() => documents(scope));
  const gt = useGT();
  const [draft, setDraft] = useState<Draft | null>(example ?? null);
  const [archive, setArchive] = useState(false),
    [query, setQuery] = useState(""),
    [edit, setEdit] = useState(false),
    [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [history, setHistory] = useState(false),
    [latest, setLatest] = useState(example?.version ?? 0);

  const index = libraryIndex(scope);
  const indexResult = useAtomValue(index);
  const refreshIndex = useAtomRefresh(index);
  const catalog = AsyncResult.getOrElse(indexResult, () => undefined);
  const shownError =
    error || (AsyncResult.isFailure(indexResult) ? errorText(Cause.squash(indexResult.cause)) : "");

  const [projectId, setProjectId] = useState(initialProject);
  const byId = new Map(available.map((choice) => [choice.id, { ...choice }]));
  function includeProject(id: string) {
    if (!id.startsWith("c:") || byId.has(id)) return;
    byId.set(id, { id, title: projectLabel(id) });
  }
  includeProject(projectId);
  draft?.links.forEach(includeProject);
  for (const entry of catalog ?? []) entry.links.forEach(includeProject);
  const choices = Array.from(byId.values());
  const projects = choices.filter((choice) => choice.id.startsWith("c:"));
  for (const group of Object.values(groupBy(projects, (choice) => choice.title))) {
    if (group.length < 2) continue;
    for (const choice of group) choice.title += " · " + projectLabel(choice.id);
  }
  const names = (ids: string[]) => ids.map((id) => byId.get(id)?.title ?? id).join(" · ");
  const [epoch, setEpoch] = useState(0);
  const [showExample, setShowExample] = useState(!!example);
  async function perform(task: () => Promise<void>) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await task();
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  }
  const leave = () => !dirty || window.confirm(gt`Leave without saving changes?`);
  function show(value: Draft | null, top?: number) {
    setDraft(value);
    setEdit(false);
    setShowExample(false);
    setDirty(false);
    onDirty?.(false);
    setLatest(top ?? value?.version ?? 0);
    setHistory(false);
    setEpoch((n) => n + 1);
    setError("");
  }
  const back = () => {
    if (busy || !leave()) return;
    show(null);
    refreshIndex();
  };
  const open = (id: string, v: number, top?: number) => {
    if (leave()) void perform(async () => show(await getDocument(id, v), top));
  };
  const change = (v: Draft) => {
    if (busy) return;
    setDraft(v);
    setDirty(true);
    onDirty?.(true);
  };
  const save = (value: Draft) =>
    perform(async () => {
      const { parts, name, links, archived, id } = value;
      const record = await saveDocument({
        name,
        links,
        archived,
        ...(id ? { id } : {}),
        version: latest,
        parts,
      });
      show({ ...record, parts });
      setArchive(record.archived);
    });
  const folders = choices.flatMap((c) =>
    c.folder && draft?.links.includes(c.id) ? [c.folder] : [],
  );
  const isOld = !!draft && draft.version < latest;
  const controls = () =>
    draft && (
      <Button
        disabled={busy || !draft.name.trim() || !draft.parts.some((p) => p.body.trim())}
        onClick={() => void save(draft)}
      >
        <BookmarkIcon />
        {isOld ? gt`Restore as new version` : draft.id ? gt`Save changes` : gt`Save and open`}
      </Button>
    );
  const files = draft?.parts ?? [];
  const docs = catalog?.filter(
    (d) =>
      d.archived === archive &&
      (!projectId || d.links.includes(projectId)) &&
      [d.name, names(d.links)].join(" ").toLowerCase().includes(query.toLowerCase()),
  );
  function row(entry: Entry) {
    const html = entry.files.some((f) => f.type === "html");
    return (
      <button
        key={entry.id}
        disabled={busy}
        onClick={() => open(entry.id, entry.version)}
        className="flex min-h-(--row-height) w-full items-center gap-2.5 border-b border-border px-2 py-1.5 text-left hover:bg-muted"
      >
        <span className="shrink-0 text-muted-foreground">
          {html ? <ChartColumnIcon className="size-4" /> : <FileTextIcon className="size-4" />}
        </span>
        <span className="min-w-0 flex-1">
          <span data-slot="row-title" className="block truncate">
            {entry.name}
          </span>
          <span className="text-xs text-muted-foreground">
            {entry.files
              .map((f) => f.type)
              .filter((t) => t !== "json")
              .join(" + ")
              .toUpperCase()}{" "}
            · v{entry.version} {names(entry.links)}
          </span>
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {new Date(entry.time).toLocaleDateString()}
        </span>
      </button>
    );
  }
  return (
    <div inert={busy} aria-busy={busy} className="flex h-full min-h-0">
      {example && (
        <aside className="hidden w-56 shrink-0 border-r border-border bg-sidebar p-3 text-sidebar-foreground md:block">
          <SidebarMenu>
            <DocumentLibraryButton onClick={back} />
          </SidebarMenu>
        </aside>
      )}
      <div
        data-plana-page=""
        className="flex h-full min-w-0 flex-1 flex-col overflow-hidden text-(length:--ui-size)"
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-(--page-gutter) py-2.5">
          <div className="flex items-center gap-2">
            {draft ? (
              <Button variant="ghost" size="compact" disabled={busy} onClick={back}>
                <ArrowLeftIcon />
                {gt`Working documents`}
              </Button>
            ) : null}
            <span className="rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
              {gt`Local`}
            </span>
          </div>
          <div className="flex gap-2">
            {draft && !showExample && !edit && !isOld && (
              <Button variant="outline" size="compact" onClick={() => setEdit(true)}>
                <PencilIcon />
                {gt`Edit`}
              </Button>
            )}
            {draft?.id && (
              <Button variant="outline" size="compact" onClick={() => setHistory(!history)}>
                <HistoryIcon />v{draft.version}
              </Button>
            )}
            {close && (
              <Button
                variant="ghost"
                size="compact"
                disabled={busy}
                onClick={() => {
                  if (leave()) close();
                }}
              >
                {gt`Close`}
              </Button>
            )}
          </div>
        </header>
        <div className="flex-1 overflow-y-auto scrollbar-gutter-both" key={epoch}>
          <div
            className={`mx-auto space-y-(--section-gap) px-(--page-gutter) pt-(--page-top) pb-10 ${draft ? "max-w-3xl" : "max-w-(--page-width)"}`}
          >
            {shownError && (
              <p role="alert" className="rounded-lg border border-destructive p-3 text-destructive">
                {shownError}
              </p>
            )}
            {!draft ? (
              <>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-3 [--primary:var(--foreground)] [--primary-foreground:var(--background)]">
                    <h1>{archive ? gt`Archived documents` : gt`Working documents`}</h1>
                    <Button
                      onClick={() => {
                        show({
                          ...emptyDraft("", [{ type: "md", title: gt`Answer`, body: "" }]),
                          links: projectId ? [projectId] : [],
                        });
                        setEdit(true);
                      }}
                    >
                      <PlusIcon />
                      {gt`New document`}
                    </Button>
                  </div>
                  <p className="text-muted-foreground">
                    {gt`Saved in this browser. Clearing site data removes these documents.`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-0 basis-full sm:max-w-96 sm:flex-1">
                    <Input
                      placeholder={gt`Search by name, project or property`}
                      value={query}
                      onChange={(e) => setQuery(e.currentTarget.value)}
                    />
                  </div>
                  {projects.length > 0 && (
                    <div className="min-w-0 max-w-full">
                      <Select value={projectId} onValueChange={(id) => setProjectId(id ?? "")}>
                        <SelectTrigger aria-label={gt`Project`}>
                          <span className="max-w-48 truncate">
                            {byId.get(projectId)?.title ?? gt`All projects`}
                          </span>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="">{gt`All projects`}</SelectItem>
                          {projects.map(({ id, title }) => (
                            <SelectItem key={id} value={id}>
                              {title}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  )}
                  <Button variant="outline" onClick={() => setArchive(!archive)}>
                    <ArchiveIcon />
                    {archive ? gt`Show active` : gt`Archived documents`}
                  </Button>
                  {example && (
                    <Button
                      variant="ghost"
                      size="compact"
                      onClick={() => {
                        show(example);
                        setShowExample(true);
                      }}
                    >
                      {gt`Show example`}
                    </Button>
                  )}
                </div>
                <div>
                  {docs?.map(row)}
                  {docs?.length === 0 && (
                    <p className="py-6 text-muted-foreground">{gt`No documents here yet.`}</p>
                  )}
                </div>
              </>
            ) : (
              <>
                {history && draft.id && (
                  <div className="flex flex-wrap gap-2">
                    {Array.from({ length: latest }, (_, i) => latest - i).map((v) => (
                      <Button
                        variant={v === draft.version ? "secondary" : "outline"}
                        size="compact"
                        key={v}
                        onClick={() => open(draft.id!, v, latest)}
                      >
                        v{v}
                      </Button>
                    ))}
                  </div>
                )}
                {edit ? (
                  <>
                    <h1 className="text-xl font-semibold">
                      {draft.id ? gt`Edit document` : gt`Save answer`}
                    </h1>
                    <label className="block space-y-2">
                      <span>{gt`Name`}</span>
                      <Input
                        autoFocus
                        value={draft.name}
                        maxLength={150}
                        onChange={(e) => change({ ...draft, name: e.currentTarget.value })}
                      />
                    </label>
                    <p className="text-muted-foreground">
                      {gt`Saved in this browser. Links are used for local search.`}
                    </p>
                    <Links choices={choices} draft={draft} change={change} />
                    {draft.parts.map((p, i) => (
                      <details
                        key={partKey(draft.parts, p)}
                        open={Boolean(draft.id) || !showExample}
                        className="space-y-2"
                      >
                        <summary className="cursor-pointer font-medium">
                          {p.title} · {p.type.toUpperCase()}
                        </summary>
                        <Textarea
                          aria-label={p.title}
                          rows={p.type === "md" ? 8 : 4}
                          value={p.body}
                          onChange={(e) => {
                            const body = e.currentTarget.value;
                            change({
                              ...draft,
                              parts: draft.parts.map((x, j) =>
                                i === j ? { type: x.type, title: x.title, body } : x,
                              ),
                            });
                          }}
                        />
                      </details>
                    ))}
                    <label className="block space-y-2">
                      <span>{gt`Add a Markdown or HTML file`}</span>
                      <input
                        type="file"
                        className="block w-full text-sm"
                        accept=".md,.html,.htm"
                        onChange={(e) => {
                          const file = e.currentTarget.files?.[0];
                          e.currentTarget.value = "";
                          if (file && /\.(md|html?)$/i.test(file.name))
                            void perform(async () => {
                              if (file.size > 5000000)
                                throw Error(gt`Choose a file smaller than 5 MB.`);
                              const part: Part = {
                                title: file.name.replace(/\.[^.]+$/, ""),
                                type: /\.md$/i.test(file.name) ? "md" : "html",
                                body: await file.text(),
                              };
                              change({
                                ...draft,
                                name: draft.name || part.title,
                                parts: [...draft.parts, part],
                              });
                            });
                        }}
                      />
                    </label>
                  </>
                ) : (
                  <>
                    {showExample && (
                      <p className="text-xs font-medium text-muted-foreground">
                        {gt`Example answer · Markdown + HTML`}
                      </p>
                    )}
                    {draft.id && (
                      <>
                        <h1>{draft.name}</h1>
                        <p className="text-xs text-muted-foreground">
                          {names(draft.links)} {isOld ? gt`Previous version` : ""}
                        </p>
                      </>
                    )}
                    <div data-content="">
                      <NativePreview
                        parts={draft.parts}
                        update={(parts) => change({ ...draft, parts })}
                      />
                    </div>
                  </>
                )}
                <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
                  {showExample && !edit ? (
                    <Button disabled={busy} onClick={() => void save(draft)}>
                      <BookmarkIcon />
                      {gt`Save answer`}
                    </Button>
                  ) : dirty || edit || isOld ? (
                    controls()
                  ) : null}
                  {edit && (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        if (draft.id || showExample) setEdit(false);
                        else back();
                      }}
                    >
                      {gt`Back`}
                    </Button>
                  )}
                  {draft.id && !isOld && edit && (
                    <Button
                      variant="ghost"
                      disabled={busy || !draft.name.trim()}
                      onClick={() => void save({ ...draft, archived: !draft.archived })}
                    >
                      {draft.archived ? <Undo2Icon /> : <ArchiveIcon />}
                      {draft.archived ? gt`Unarchive` : gt`Archive document`}
                    </Button>
                  )}
                  {draft.id && edit && !dirty && !draft.archived && share && (
                    <ShareRevision
                      {...share}
                      key={JSON.stringify([share.org.id, draft.id, draft.version, folders])}
                      draft={draft}
                      folders={folders}
                    />
                  )}
                  {edit &&
                    files.map((f) => (
                      <Button
                        key={partKey(files, f)}
                        variant="ghost"
                        size="compact"
                        onClick={() => download(f)}
                      >
                        <DownloadIcon />
                        {f.type.toUpperCase()}
                      </Button>
                    ))}
                  {dirty && (
                    <span className="text-xs text-muted-foreground">{gt`Unsaved changes`}</span>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
export default function Workspace({
  scope,
  project,
  close,
}: {
  scope: string;
  project: DocumentProject | undefined;
  close: () => void;
}) {
  const gt = useGT();
  const [dirty, setDirty] = useState(false);
  const catalog = useAtomValue(planaCatalog);
  const { data: org } = authClient.useActiveOrganization();
  const environmentId = catalog?.environmentId;
  const app = catalog?.app;
  const choices: Choice[] =
    app && environmentId
      ? [
          ...decodeProperties(
            readCachedSidebarTool(sidebarCacheKey(environmentId, app.id + ".properties.list", {})),
          ).map((p) => ({
            id: "p:" + p.id,
            title: p.title,
            ...(p.sourceFolder ? { folder: p.sourceFolder } : {}),
          })),
          ...decodeProjectCases(
            readCachedSidebarTool(
              sidebarCacheKey(environmentId, app.id + ".cases.list", OPEN_PROJECTS),
            ),
          ).map((c) => ({ id: projectLink(c), title: c.title })),
        ]
      : [];
  const initialProject = project ? projectLink(project, app?.id) : "";
  if (project && !choices.some((c) => c.id === initialProject))
    choices.push({ id: initialProject, title: project.title });
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (
          !v &&
          (!dirty || window.confirm(gt`Close working documents and discard unsaved changes?`))
        )
          close();
      }}
    >
      <DialogPopup showCloseButton={false} className="h-[88dvh] w-[94vw] max-w-6xl">
        <DialogTitle className="sr-only">{gt`Working documents`}</DialogTitle>
        <LocalLibrary
          onDirty={setDirty}
          close={close}
          scope={scope}
          initialProject={initialProject}
          choices={choices}
          share={
            org && app?.filesTool && environmentId ? { org, environmentId, app: app.id } : undefined
          }
        />
      </DialogPopup>
    </Dialog>
  );
}
