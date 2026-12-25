import "../pageLayout.css";
import { SidebarInset, SidebarMenu } from "~/components/ui/sidebar";
import { Spinner } from "~/components/ui/spinner";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { T, useGT, msg } from "gt-react";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import { useBlocker } from "@tanstack/react-router";
import { groupBy } from "effect/Array";
import { AsyncResult, Atom } from "effect/reactivity";
import { readCachedSidebarTool, sidebarCacheKey } from "../sidebarCache";
import { authClient, usePlanaAuth } from "~/auth/planaAuthClient";
import {
  appTool,
  documentLibraryTool,
  enterPlanaPage,
  planaCatalog,
  planaSidebarView,
} from "../projectSidebarState";
import { OPEN_PROJECTS } from "../projectChat";
import {
  decodeProjectCase,
  decodeProjectCases,
  decodeProperties,
  findPropertyApp,
  ROOT_VIEW,
} from "../projectSidebar.logic";
import { DocumentLibraryButton, useDocumentTarget } from "./LocalDocumentsButton";
import { ShareRevision } from "./ShareRevision";
import { useState, useEffect, useLayoutEffect } from "react";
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
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { isConfirmDialogActive, requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { NativePreview, exportBody } from "./NativePreview";
import {
  isDocumentProject,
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
  example,
  scope = "example",
  choices: available = [],
  initialProject = "",
  share,
  isSamePage,
  onDirty,
  onStay,
}: {
  example?: Draft;
  scope?: string;
  choices?: Choice[];
  initialProject?: string;
  share?:
    | { org: { name: string; id: string }; environmentId: EnvironmentId; app: string }
    | undefined;
  isSamePage?: (next: { pathname: string; search: object }) => boolean;
  onDirty?: (dirty: boolean) => void;
  onStay?: () => void;
}) {
  const [{ library, saveDocument, getDocument }] = useState(() => documents(scope));
  const gt = useGT();
  const [draft, setDraft] = useState<Draft | null>(example ?? null);
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof library>>>();
  const [archive, setArchive] = useState(false),
    [query, setQuery] = useState(""),
    [edit, setEdit] = useState(false),
    [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [history, setHistory] = useState(false),
    [latest, setLatest] = useState(example?.version ?? 0);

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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the browser document index when the library opens
  useEffect(() => {
    let active = true;
    void library().then(
      (v) => {
        if (active) setCatalog(v);
      },
      (e) => {
        if (active) setError(errorText(e));
      },
    );
    return () => {
      active = false;
    };
  }, [library]);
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
  const leave = async () => {
    if (!dirty) return true;
    if (isConfirmDialogActive()) return false;
    const message = gt`Leave without saving changes?`;
    return (
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message)
    );
  };
  useBlocker({
    disabled: !dirty,
    shouldBlockFn: async ({ next }) => {
      if (isSamePage?.(next)) return false;
      if (await leave()) {
        onDirty?.(false);
        return false;
      }
      onStay?.();
      return true;
    },
    enableBeforeUnload: () => dirty,
  });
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
  const back = async () => {
    if (busy || !(await leave())) return;
    show(null);
    void perform(async () => setCatalog(await library()));
  };
  const open = async (id: string, v: number, top?: number) => {
    if (await leave()) void perform(async () => show(await getDocument(id, v), top));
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
  const matches = catalog?.filter(
    (d) =>
      d.archived === archive &&
      [d.name, names(d.links)].join(" ").toLowerCase().includes(query.toLowerCase()),
  );
  const docs = matches?.filter((d) => !projectId || d.links.includes(projectId));
  const hiddenByProject = (matches?.length ?? 0) - (docs?.length ?? 0);
  function row(entry: Entry) {
    const html = entry.files.some((f) => f.type === "html");
    return (
      <button
        key={entry.id}
        disabled={busy}
        onClick={() => void open(entry.id, entry.version)}
        className="flex min-h-(--row-height) w-full items-center gap-2.5 px-3 py-1.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="shrink-0 text-muted-foreground">
          {html ? <ChartColumnIcon className="size-4" /> : <FileTextIcon className="size-4" />}
        </span>
        <span className="min-w-0 flex-1">
          <span data-slot="row-title" className="block truncate">
            {entry.name}
          </span>
          <span className="text-xs text-muted-foreground">
            {[
              entry.files
                .map((f) => f.type)
                .filter((t) => t !== "json")
                .join(" + ")
                .toUpperCase(),
              "v" + entry.version,
              names(entry.links),
            ]
              .filter(Boolean)
              .join(" · ")}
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
            <DocumentLibraryButton onClick={() => void back()} />
          </SidebarMenu>
        </aside>
      )}
      <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden">
        <header
          className={cn(
            "flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4",
            !isElectron && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          )}
        >
          {draft ? (
            <Button
              className="min-w-0 shrink"
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => void back()}
            >
              <ArrowLeftIcon />
              <span className="truncate">{gt`Working documents`}</span>
            </Button>
          ) : (
            <span className="min-w-0 truncate text-sm font-semibold">{gt`Working documents`}</span>
          )}
          <div className="flex shrink-0 gap-2">
            {draft && !showExample && !edit && !isOld && (
              <Button variant="outline" size="xs" onClick={() => setEdit(true)}>
                <PencilIcon />
                {gt`Edit`}
              </Button>
            )}
            {draft?.id && (
              <Button variant="outline" size="xs" onClick={() => setHistory(!history)}>
                <HistoryIcon />v{draft.version}
              </Button>
            )}
          </div>
        </header>
        <div
          data-plana-page=""
          className="flex-1 overflow-y-auto scrollbar-gutter-both text-(length:--ui-size)"
          key={epoch}
        >
          <div
            className={`mx-auto space-y-(--section-gap) px-(--page-gutter) pt-(--page-top) pb-10 ${draft ? "max-w-3xl" : "max-w-(--page-width)"}`}
          >
            {error && (
              <p role="alert" className="rounded-lg border border-destructive p-3 text-destructive">
                {error}
              </p>
            )}
            {!draft ? (
              <>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h1>{gt`Working documents`}</h1>
                    <Button
                      variant="outline"
                      size="sm"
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
                  <ToggleGroup
                    aria-label={gt`Documents to show`}
                    value={[archive ? "archived" : "active"]}
                    onValueChange={([value]) => {
                      if (value) setArchive(value === "archived");
                    }}
                  >
                    <ToggleGroupItem value="active">
                      {gt({ context: "documents that are not archived" })`Active`}
                    </ToggleGroupItem>
                    <ToggleGroupItem value="archived">
                      {gt({ context: "documents that are archived" })`Archived`}
                    </ToggleGroupItem>
                  </ToggleGroup>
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
                {docs && (
                  <div className="divide-y divide-border/75 overflow-hidden rounded-lg border border-border/75 bg-card/40 shadow-xs/5">
                    {docs.map(row)}
                    {docs.length === 0 && (
                      <div className="flex flex-col items-center gap-2 px-3 py-10 text-center text-muted-foreground">
                        <FileTextIcon className="size-5" />
                        <p>{query ? gt`No matches.` : gt`No documents here yet.`}</p>
                        {hiddenByProject > 0 && (
                          <Button variant="outline" size="xs" onClick={() => setProjectId("")}>
                            {gt`All projects (${{ count: hiddenByProject }})`}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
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
                        onClick={() => void open(draft.id!, v, latest)}
                      >
                        v{v}
                      </Button>
                    ))}
                  </div>
                )}
                {edit ? (
                  <>
                    <h1>{draft.id ? gt`Edit document` : gt`Save answer`}</h1>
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
                      <div className="space-y-1">
                        <h1>{draft.name}</h1>
                        <p className="text-xs text-muted-foreground">
                          {names(draft.links)} {isOld ? gt`Previous version` : ""}
                        </p>
                      </div>
                    )}
                    <div data-content="">
                      <NativePreview
                        parts={draft.parts}
                        update={(parts) => change({ ...draft, parts })}
                      />
                    </div>
                  </>
                )}
                <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4 empty:hidden">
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
                        else void back();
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

const noList = Atom.make(AsyncResult.initial<unknown>());

function useAppData(
  environmentId: EnvironmentId,
  app: { id: string; showCaseTool: string } | null,
  tool: string,
  args: Readonly<Record<string, unknown>>,
) {
  const name = `${app?.id}.${tool}`;
  const result = useAtomValue(app ? appTool(environmentId, app.showCaseTool, name, args) : noList);
  return (
    AsyncResult.getOrElse(result, () => null) ??
    readCachedSidebarTool(sidebarCacheKey(environmentId, name, args))
  );
}

export function DocumentsPage({
  environmentId,
  project,
}: {
  environmentId: EnvironmentId;
  project: DocumentProject | undefined;
}) {
  const gt = useGT();
  const available = useDocumentTarget(environmentId);
  const live = available && !available.app ? available : null;
  const catalog = useAtomValue(planaCatalog);
  const { isLoaded, orgId, userId } = usePlanaAuth();
  // Follow the catalog, but never let it unmount a library with unsaved edits.
  const [kept, setKept] = useState(live);
  const [dirtyScope, setDirtyScope] = useState<string | null>(null);
  const sameAccount = kept?.scope === JSON.stringify([orgId, userId, environmentId, kept?.appId]);
  const hold = sameAccount && (dirtyScope === kept?.scope || !available);
  if (!sameAccount && dirtyScope !== null) setDirtyScope(null);
  if (live && !hold && live.scope !== kept?.scope) setKept(live);
  const target = hold ? kept : live;
  const { data: org } = authClient.useActiveOrganization();
  const appId = target?.appId;
  const link = project && projectLink(project, appId);
  const app = target && { id: target.appId, showCaseTool: target.showCaseTool };
  const properties = decodeProperties(useAppData(environmentId, app, "properties.list", {}));
  const cases = decodeProjectCases(useAppData(environmentId, app, "cases.list", OPEN_PROJECTS));
  const secondary = project?.app !== undefined && project.app !== appId;
  const [current] = decodeProjectCase(
    useAppData(
      environmentId,
      project && target ? (secondary ? findPropertyApp(target.shown, project.app) : app) : null,
      "cases.get",
      { desk: project?.desk, key: project?.key },
    ),
  );
  const syncSidebar = () => {
    if (!appId) return;
    // The sidebar shows the primary app's projects. Another app's project only filters the page.
    if (!project || secondary) {
      appAtomRegistry.set(planaSidebarView(environmentId, appId), ROOT_VIEW);
      return;
    }
    enterPlanaPage(appAtomRegistry, environmentId, documentLibraryTool({ id: appId }), {
      project: { app: appId, desk: project.desk, key: project.key },
    });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish the page's project to the Plana sidebar registry before paint, as MCP pages do
  useLayoutEffect(syncSidebar, [environmentId, appId, project]);
  const choices: Choice[] = appId
    ? [
        ...properties.map((p) => ({
          id: "p:" + p.id,
          title: p.title,
          ...(p.sourceFolder ? { folder: p.sourceFolder } : {}),
        })),
        ...cases.map((c) => ({ id: projectLink(c), title: c.title })),
      ]
    : [];
  if (project && link && !choices.some((c) => c.id === link))
    choices.push({ id: link, title: current?.title ?? project.title });
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Working documents`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <div className="min-h-0 flex-1 bg-background">
        {target ? (
          <LocalLibrary
            key={JSON.stringify([target.scope, link])}
            scope={target.scope}
            initialProject={link ?? ""}
            choices={choices}
            isSamePage={({ pathname, search }) =>
              pathname === `/${environmentId}/pages/local/documents` &&
              ("project" in search && isDocumentProject(search.project)
                ? projectLink(search.project, appId)
                : undefined) === link
            }
            onDirty={(dirty) => setDirtyScope(dirty ? target.scope : null)}
            onStay={syncSidebar}
            share={org && target.filesTool ? { org, environmentId, app: target.appId } : undefined}
          />
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            {!isLoaded || (catalog?.app === null && catalog.loading) ? (
              <Spinner className="size-5" />
            ) : (
              <p>
                <T>This page is not available.</T>
              </p>
            )}
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
