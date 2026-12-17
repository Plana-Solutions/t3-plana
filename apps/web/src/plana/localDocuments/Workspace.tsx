import { useGT, msg } from "gt-react";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { authClient, usePlanaAuth } from "~/auth/planaAuthClient";
import { planaCatalog, appTool } from "../projectSidebarState";
import { OPEN_PROJECTS } from "../projectChat";
import { decodeProperties, decodeProjectCases, type PropertyApp } from "../projectSidebar.logic";
import { ShareRevision } from "./ShareRevision";
import { useState, useEffect, type ReactNode } from "react";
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
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAssetUrls } from "~/assets/assetUrls";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { NativePreview } from "./NativePreview";
import type { Source } from "./LocalDocumentsButton";
import {
  attachments,
  emptyDraft,
  documents,
  titleFor,
  type Draft,
  type Entry,
  type Part,
  partKey,
} from "./files";

function download(part: Part) {
  const url = URL.createObjectURL(new Blob([part.body], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = part.title + "." + part.type;
  a.click();
  URL.revokeObjectURL(url);
}
const errorText = (e: unknown) =>
  e instanceof Error ? e.message : m(msg("Something went wrong."));
type Load = () => Promise<Part[]>;
function WithAttachments({
  environmentId,
  refs,
  children,
}: {
  environmentId: EnvironmentId;
  refs: ReturnType<typeof attachments>;
  children: (load: Load) => ReactNode;
}) {
  const gt = useGT();
  const urls = useAssetUrls(
    environmentId,
    refs.map((r) => ({
      _tag: "attachment",
      attachmentId: r.attachmentId,
      fileName: htmlRenderFileName(r.title),
      mimeType: "text/html",
      disposition: "inline",
    })),
  );
  return children(() =>
    Promise.all(
      refs.map(async (r, i) => {
        const url = urls[i];
        if (!url) throw Error(gt`Wait for the visualization to load and try again.`);
        const res = await fetch(url, { referrerPolicy: "no-referrer" });
        if (!res.ok || !res.headers.get("content-type")?.includes("text/html"))
          throw Error(gt`Could not load the visualization.`);
        return { type: "html" as const, title: r.title, body: await res.text() };
      }),
    ),
  );
}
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
  source,
  example,
  scope = "example",
  choices = [],
  share,
  close,
}: {
  source: Source;
  example?: Draft;
  scope?: string;
  choices?: Choice[];
  share?:
    | { org: { name: string; id: string }; environmentId: EnvironmentId; app: string }
    | undefined;
  close?: () => void;
}) {
  const [{ library, saveDocument, getDocument }] = useState(() => documents(scope));
  const names = (ids: string[]) =>
    ids.map((id) => choices.find((c) => c.id === id)?.title ?? id).join(" · ");
  const gt = useGT();
  const [refs] = useState(() => attachments(source));
  const [draft, setDraft] = useState<Draft | null>(
    () =>
      example ??
      (source.kind === "library"
        ? null
        : source.kind === "html"
          ? emptyDraft(source.title, [])
          : emptyDraft(titleFor(source.text) || gt`New document`, [
              { type: "md", title: gt`Answer`, body: source.text },
            ])),
  );
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof library>>>();
  const [archive, setArchive] = useState(false),
    [query, setQuery] = useState(""),
    [edit, setEdit] = useState(!example && source.kind !== "library"),
    [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [history, setHistory] = useState(false),
    [latest, setLatest] = useState(0);
  const [include, setInclude] = useState(true);
  const [epoch, setEpoch] = useState(0);
  const [showExample, setShowExample] = useState(!!example);
  const env =
    source.kind === "html"
      ? source.environmentId
      : source.kind === "answer"
        ? source.thread?.environmentId
        : null;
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
    } finally {
      setBusy(false);
    }
  }
  const leave = () => !dirty || window.confirm(gt`Leave without saving changes?`);
  function show(value: Draft | null, top = value?.version ?? 0) {
    setDraft(value);
    setEdit(false);
    setShowExample(false);
    setDirty(false);
    setLatest(top);
    setHistory(false);
    setEpoch((n) => n + 1);
    setError("");
  }
  const back = () => {
    if (!leave()) return;
    show(null);
    void perform(async () => setCatalog(await library()));
  };
  const open = (id: string, v: number, top?: number) => {
    if (leave()) void perform(async () => show(await getDocument(id, v), top));
  };
  const change = (v: Draft) => {
    setDraft(v);
    setDirty(true);
  };
  const save = (value: Draft, load?: Load) =>
    perform(async () => {
      const extra = load && include ? await load() : [];
      const parts = [...value.parts, ...extra];
      const { name, links, archived, id } = value;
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
  const isOld = !!draft && draft.version < latest;
  const controls = (load?: Load) =>
    draft && (
      <Button
        disabled={
          busy ||
          !draft.name.trim() ||
          (!draft.parts.some((p) => p.type !== "json" && p.body.trim()) && !(load && include))
        }
        onClick={() => void save(draft, load)}
      >
        <BookmarkIcon />
        {isOld ? gt`Restore as new version` : draft.id ? gt`Save changes` : gt`Save and open`}
      </Button>
    );
  const files = draft?.parts.filter((p) => p.type !== "json") ?? [];
  const docs = catalog?.filter(
    (d) =>
      d.archived === archive &&
      [d.name, names(d.links)].join(" ").toLowerCase().includes(query.toLowerCase()),
  );
  function row(entry: Entry) {
    const html = entry.files.some((f) => f.type === "html");
    return (
      <button
        key={entry.id}
        disabled={busy}
        onClick={() => open(entry.id, entry.version)}
        className="flex w-full items-center gap-4 border-b border-border py-4 text-left hover:bg-accent/40"
      >
        <span className="rounded-lg bg-muted p-3">
          {html ? <ChartColumnIcon className="size-5" /> : <FileTextIcon className="size-5" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{entry.name}</span>
          <span className="text-xs text-muted-foreground">
            {entry.files
              .map((f) => f.type)
              .filter((t) => t !== "json")
              .join(" + ")
              .toUpperCase()}{" "}
            · v{entry.version} {names(entry.links)}
          </span>
        </span>
        <span className="text-xs text-muted-foreground">
          {new Date(entry.time).toLocaleDateString()}
        </span>
      </button>
    );
  }
  return (
    <div className="flex h-full flex-col overflow-hidden text-sm">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          {draft ? (
            <Button variant="ghost" size="compact" disabled={busy} onClick={back}>
              <ArrowLeftIcon />
              {gt`Working documents`}
            </Button>
          ) : (
            <strong>{gt`Working documents`}</strong>
          )}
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
        <div className="mx-auto max-w-3xl space-y-5 px-5 py-6 sm:px-8">
          {error && (
            <p role="alert" className="rounded-lg border border-destructive p-3 text-destructive">
              {error}
            </p>
          )}
          {!draft ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h1 className="text-2xl font-semibold tracking-tight">
                  {archive ? gt`Archived documents` : gt`Working documents`}
                </h1>
                <Button
                  variant="outline"
                  onClick={() => {
                    show(emptyDraft("", [{ type: "md", title: gt`Answer`, body: "" }]));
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
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  placeholder={gt`Search by name, project or property`}
                  value={query}
                  onChange={(e) => setQuery(e.currentTarget.value)}
                />
                <Button size="compact" variant="ghost" onClick={() => setArchive(!archive)}>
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
                  {!draft.id && refs.length > 0 && (
                    <label className="flex gap-2">
                      <Checkbox
                        disabled={source.kind === "html"}
                        checked={include}
                        onCheckedChange={(v) => {
                          setInclude(v);
                          setDirty(true);
                        }}
                      />
                      {gt`Include interactive HTML`} ({refs.map((r) => r.title).join(", ")})
                    </label>
                  )}
                  {draft.parts.map((p, i) =>
                    p.type === "json" ? null : (
                      <details
                        key={partKey(draft.parts, p)}
                        open={Boolean(draft.id) || (!showExample && source.kind === "library")}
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
                              parts: draft.parts
                                .map((x, j) => (i === j ? { ...x, body } : x))
                                .filter(
                                  (x) =>
                                    p.type !== "html" ||
                                    x.type !== "json" ||
                                    x.title !== "controls-" + i,
                                ),
                            });
                          }}
                        />
                      </details>
                    ),
                  )}
                  <label className="block space-y-2">
                    <span>{gt`Add a Markdown or HTML file`}</span>
                    <input
                      type="file"
                      className="block w-full text-sm"
                      accept=".md,.html,.htm"
                      onChange={(e) => {
                        const file = e.currentTarget.files?.[0];
                        if (file)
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
                      <h1 className="text-2xl font-semibold tracking-tight">{draft.name}</h1>
                      <p className="text-xs text-muted-foreground">
                        {names(draft.links)} {isOld ? gt`Previous version` : ""}
                      </p>
                    </>
                  )}
                  <NativePreview
                    parts={draft.parts}
                    update={(parts) => change({ ...draft, parts })}
                  />
                </>
              )}
              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
                {showExample && !edit ? (
                  <Button onClick={() => setEdit(true)}>
                    <BookmarkIcon />
                    {gt`Save answer`}
                  </Button>
                ) : !draft.id && env && refs.length > 0 ? (
                  <WithAttachments environmentId={env} refs={refs}>
                    {controls}
                  </WithAttachments>
                ) : (
                  controls()
                )}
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
                {draft.id && !isOld && !edit && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void save({ ...draft, archived: !draft.archived })}
                  >
                    {draft.archived ? <Undo2Icon /> : <ArchiveIcon />}
                    {draft.archived ? gt`Unarchive` : gt`Archive document`}
                  </Button>
                )}
                {draft.id && !edit && !dirty && !draft.archived && share && (
                  <ShareRevision
                    {...share}
                    key={draft.version}
                    draft={draft}
                    folders={choices.flatMap((c) =>
                      c.folder && draft.links.includes(c.id) ? [c.folder] : [],
                    )}
                  />
                )}
                {files.map((f) => (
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
  );
}
export default function Workspace({ source, close }: { source: Source; close: () => void }) {
  const gt = useGT();
  const catalog = useAtomValue(planaCatalog);
  const { orgId, userId } = usePlanaAuth();
  const { data: org } = authClient.useActiveOrganization();
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && window.confirm(gt`Close working documents and discard unsaved changes?`)) close();
      }}
    >
      <DialogPopup showCloseButton={false} className="h-[88dvh] w-[94vw] max-w-4xl">
        <DialogTitle className="sr-only">{gt`Working documents`}</DialogTitle>
        {catalog?.app &&
        (source.kind === "library" ||
          (source.kind === "answer" ? source.thread?.environmentId : source.environmentId) ===
            catalog.environmentId) &&
        org &&
        org.id === orgId &&
        userId &&
        catalog.pages?.server === "executor" ? (
          <ConnectedLibrary
            key={JSON.stringify([orgId, userId, catalog.environmentId, catalog.app.id])}
            scope={JSON.stringify([orgId, userId, catalog.environmentId, catalog.app.id])}
            environmentId={catalog.environmentId}
            org={org}
            app={catalog.app}
            source={source}
            close={close}
          />
        ) : (
          <p>{gt`Open a Plana workspace to save documents.`}</p>
        )}
      </DialogPopup>
    </Dialog>
  );
}
function ConnectedLibrary({
  scope,
  environmentId,
  app,
  org,
  source,
  close,
}: {
  scope: string;
  environmentId: EnvironmentId;
  app: PropertyApp;
  org: { id: string; name: string };
  source: Source;
  close: () => void;
}) {
  const props = useAtomValue(appTool(environmentId, app.showCaseTool, app.id + ".properties.list"));
  const cases = useAtomValue(
    appTool(environmentId, app.showCaseTool, app.id + ".cases.list", OPEN_PROJECTS),
  );
  const choices: Choice[] = [
    ...decodeProperties(AsyncResult.getOrElse(props, () => null)).map((p) => ({
      id: "p:" + p.id,
      title: p.title,
      ...(p.sourceFolder ? { folder: p.sourceFolder } : {}),
    })),
    ...decodeProjectCases(AsyncResult.getOrElse(cases, () => null)).map((c) => ({
      id: "c:" + c.desk + ":" + c.key,
      title: c.title,
    })),
  ];
  return (
    <LocalLibrary
      source={source}
      close={close}
      scope={scope}
      choices={choices}
      share={app.filesTool ? { org, environmentId, app: app.id } : undefined}
    />
  );
}
