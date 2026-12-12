import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { issueTrackerBindings } from "@t3tools/client-runtime/state/issue-trackers";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  EXECUTOR_TRACKER,
  executorDeskScope,
  issueTrackerBindingScopes,
  parseExecutorDeskScope,
  type EnvironmentId,
  type McpAppPagesApp,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { Link, useMatchRoute, useRouter } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import {
  AppWindowIcon,
  ArrowLeftIcon,
  Building2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  LayoutDashboardIcon,
  MessageSquareIcon,
  PlusIcon,
} from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import { SidebarDraftBlock } from "../components/sidebar/SidebarDraftBlock";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar";
import { Skeleton } from "../components/ui/skeleton";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import {
  AppPagesMenu,
  ManageAppsButton,
  McpAppPagesSidebarGroup,
  useAppPageLink,
} from "../mcpAppPages/McpAppPagesSidebarGroup";
import { formatAppPageTitle } from "../mcpAppPages/pageLabels";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useHiddenThreadKeys,
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { issueEnvironment } from "../state/issues";
import { issueTrackerEnvironment } from "../state/issueTrackers";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import {
  caseDisplayKey,
  caseIssueKey,
  decodeProjectCase,
  decodeProjectCases,
  decodeProjectFiles,
  decodeProperties,
  isExecutorAppLink,
  looseChats,
  openProjectView,
  projectChats,
  ROOT_VIEW,
  safeHttpsUrl,
  type ProjectCase,
  type ProjectFileRow,
  type PropertyApp,
  type PropertySelection,
} from "./projectSidebar.logic";
import {
  appTool,
  caseLinks,
  createBlankProject,
  planaCatalog,
  planaSidebarView,
  presignProjectFile,
  showMoreItems,
  type PendingCaseLink,
} from "./projectSidebarState";

const NO_LINKED_THREADS: ReadonlyArray<never> = [];
const LOOSE_CHAT_LIMIT = 20;
const PROJECT_PAGE_SIZE = 50;
const OPEN_PROJECTS = { state: "open", limit: PROJECT_PAGE_SIZE };
const CLOSED_PROJECTS = { state: "closed", limit: PROJECT_PAGE_SIZE };
const EMPTY_ARGS: Readonly<Record<string, unknown>> = {};
const IDLE_RESULT_ATOM = Atom.make(AsyncResult.initial<unknown>());

interface PlanaSidebarTarget {
  readonly environmentId: EnvironmentId;
  readonly app: PropertyApp;
  readonly sidebarApps: ReadonlyArray<McpAppPagesApp>;
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly hidden: ReadonlyArray<string>;
  readonly server: string;
  readonly deskProjects: ReadonlyMap<string, ScopedProjectRef | null> | null;
}

interface PendingCatalog {
  readonly catalogOnly?: boolean;
  readonly environmentId: EnvironmentId;
  readonly app: null;
  readonly loading: boolean;
}

const findPendingLink = (
  pending: ReadonlyArray<{ readonly link: PendingCaseLink }>,
  environmentId: EnvironmentId,
  threadId: string,
  projectId: string,
  scopePrefix = "",
) =>
  pending.find(
    ({ link }) =>
      link.threadRef.environmentId === environmentId &&
      link.threadRef.threadId === threadId &&
      link.projectId === projectId &&
      link.key.scope.startsWith(scopePrefix),
  )?.link;

export function usePlanaSidebar(): PlanaSidebarTarget | PendingCatalog | null {
  const catalog = useAtomValue(planaCatalog);
  const projects = useProjects();
  const connections = useEnvironmentQuery(
    catalog?.app
      ? issueTrackerEnvironment.connections({ environmentId: catalog.environmentId, input: {} })
      : null,
  );
  if (!catalog?.app) return catalog;
  const { environmentId, pages, hidden, shown, app } = catalog;
  const bindings = issueTrackerBindings(connections.data);
  const deskProjects = new Map<string, ScopedProjectRef | null>();
  const primary = new Set<string>();
  for (const project of projects) {
    if (project.environmentId !== environmentId) continue;
    const binding = bindings[project.id];
    if (binding?.tracker !== EXECUTOR_TRACKER) continue;
    for (const scope of new Set(issueTrackerBindingScopes(binding))) {
      const exact = binding.scope === scope;
      if (!exact && primary.has(scope)) continue;
      const ambiguous = exact ? primary.has(scope) : deskProjects.has(scope);
      if (exact) primary.add(scope);
      deskProjects.set(scope, ambiguous ? null : scopeProjectRef(environmentId, project.id));
    }
  }
  return {
    environmentId,
    app,
    sidebarApps: shown.map((other) =>
      other.id === app.id
        ? { ...other, rows: [], pages: other.pages.filter((p) => p.pageTool !== app.overviewTool) }
        : other,
    ),
    apps: pages.apps,
    hidden,
    server: pages.server,
    deskProjects: connections.data === null ? null : deskProjects,
  };
}

function linkedCase(thread: EnvironmentThreadShell, appId: string | null) {
  const links = thread.issues?.filter((link) => isExecutorAppLink(link, appId));
  return links?.length === 1 ? links[0] : undefined;
}

export function usePlanaChat(thread: EnvironmentThreadShell | undefined) {
  const target = useAtomValue(planaCatalog);
  const pending = useAtomValue(caseLinks.pending);
  const projects = useEnvironmentQuery(
    target?.app && thread?.environmentId === target.environmentId
      ? appTool(
          target.environmentId,
          target.app.showCaseTool,
          `${target.app.id}.cases.list`,
          OPEN_PROJECTS,
        )
      : null,
  );
  if (!target || !thread || target.environmentId !== thread.environmentId) return null;
  const appId = target.app?.id ?? null;
  const draft = findPendingLink(
    pending,
    thread.environmentId,
    thread.id,
    thread.projectId,
    appId ? `${appId}/` : "",
  );
  const project = linkedCase(thread, appId) ?? (draft && { ...draft, ...draft.key });
  if (!project) return { title: null };
  const current =
    target.app &&
    decodeProjectCases(projects.data).find(
      (item) =>
        item.key === project.key && executorDeskScope(target.app!.id, item.desk) === project.scope,
    );
  return { title: `${project.displayKey} ${current?.title ?? project.title}` };
}

function Section(props: {
  readonly title: ReactNode;
  readonly action?: ReactNode;
  readonly loading?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <SidebarGroup>
      <div className="flex h-7 items-center justify-between px-2">
        <h2 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
          {props.title}
        </h2>
        {props.action}
      </div>
      {props.loading ? (
        <div aria-hidden="true" className="space-y-0.5">
          {["w-3/5", "w-4/5", "w-1/2"].map((w) => (
            <div key={w} className={`flex h-8 items-center gap-2 px-2 ${w}`}>
              <Skeleton className="size-4" />
              <Skeleton shape="pill" className="h-2.5 flex-1" />
            </div>
          ))}
        </div>
      ) : null}
      {props.children === undefined ? null : <SidebarMenu>{props.children}</SidebarMenu>}
    </SidebarGroup>
  );
}

const emptyNote = (content: ReactNode) => (
  <p className="px-2 py-1 text-muted-foreground text-xs">{content}</p>
);

function actionRow(
  icon: ReactNode,
  label: string,
  onClick: () => void,
  opts?: { readonly disabled?: boolean; readonly expanded?: boolean },
) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        disabled={opts?.disabled}
        aria-expanded={opts?.expanded}
        onClick={onClick}
      >
        {icon}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function useAppItems<A>(
  target: PlanaSidebarTarget | null,
  name: string,
  args: Readonly<Record<string, unknown>>,
  decode: (structured: unknown) => ReadonlyArray<A>,
) {
  const gt = useGT();
  const result = useAtomValue(
    target ? appTool(target.environmentId, target.app.showCaseTool, name, args) : IDLE_RESULT_ATOM,
  );
  if (!target) {
    return {
      items: [] as ReadonlyArray<A>,
      loading: false,
      unavailable: false,
      unconfigured: false,
      more: null,
    };
  }
  const page = AsyncResult.getOrElse(result, () => null);
  const loading = AsyncResult.isInitial(result) || (result._tag !== "Success" && result.waiting);
  const hasMore = Boolean(
    page && typeof page === "object" && "nextCursor" in page && page.nextCursor,
  );
  return {
    items: decode(page),
    loading,
    unavailable: !loading && !page,
    unconfigured: Boolean(
      page && typeof page === "object" && "configured" in page && page.configured === false,
    ),
    more: hasMore
      ? actionRow(
          <ChevronDownIcon className="size-4" />,
          gt`Show more`,
          () =>
            showMoreItems(
              appAtomRegistry,
              target.environmentId,
              target.app.showCaseTool,
              name,
              args,
            ),
          { disabled: result.waiting },
        )
      : null,
  };
}

function ChatRow({
  environmentId,
  threadId,
  title,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ReturnType<typeof looseChats>[number]["id"];
  readonly title: string;
  readonly onNavigate: () => void;
}) {
  const matchRoute = useMatchRoute();
  const isActive =
    matchRoute({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
      fuzzy: false,
    }) !== false && !matchRoute({ to: "/$environmentId/pages/$pageTool" });
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        isActive={isActive}
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId, threadId }}
            onClick={onNavigate}
          />
        }
      >
        <MessageSquareIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function PropertyRow({
  target,
  property,
  onNavigate,
}: {
  readonly target: PlanaSidebarTarget;
  readonly property: PropertySelection & { readonly subtitle?: string | null | undefined };
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const route = useThreadRouteTarget();
  const { environmentId, app } = target;
  const link = useAppPageLink(environmentId);
  const ref = mcpAppResourceContextRecord(
    {
      environmentId,
      appId: app.id,
      pageTool: app.showPropertyTool,
      arguments: { id: property.id },
      ...(property.modelContext ? { modelContext: property.modelContext } : {}),
    },
    property.title,
  );
  const draft = useComposerDraftStore((state) => {
    if (route?.kind === "server" && route.threadRef.environmentId === environmentId) {
      return route.threadRef;
    }
    if (
      route?.kind === "draft" &&
      state.getDraftSession(route.draftId)?.environmentId === environmentId
    ) {
      return route.draftId;
    }
    return null;
  });
  const attached = useComposerDraftStore(
    (state) =>
      draft !== null &&
      state.getComposerDraft(draft)?.environmentContexts.some((r) => r.contextId === ref.contextId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <SidebarMenuItem className={draft !== null && canOperate ? "flex items-center" : undefined}>
      <SidebarMenuButton
        size="sm"
        {...link(app.showPropertyTool, onNavigate, { args: ref.arguments })}
      >
        <Building2Icon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{property.title}</span>
        {property.subtitle ? (
          <span className="shrink-0 text-muted-foreground text-xs">{property.subtitle}</span>
        ) : null}
      </SidebarMenuButton>
      {draft !== null && canOperate ? (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={`${gt`Add to chat`} · ${property.title}`}
          title={gt`Add to chat`}
          disabled={attached}
          onClick={() => {
            useComposerDraftStore.getState().addEnvironmentContexts(draft, [ref]);
            onNavigate();
          }}
        >
          <PlusIcon className="size-3.5" />
        </Button>
      ) : null}
    </SidebarMenuItem>
  );
}

function LooseChats({
  environmentId,
  appId,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly appId: string | null;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const [requested, setRequested] = useState<number | null>(null);
  const chatLimit = requested ?? LOOSE_CHAT_LIMIT;
  const shells = useQuietThreadShells();
  const chats = looseChats(shells, environmentId, appId);
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId, projectIds: null }],
    expanded: requested !== null,
    visibleCount: chatLimit,
  });
  useOlderSettledShelfGrowth(shelf, chats);
  const hasMore =
    chats.length > chatLimit ||
    (shelf.environments.get(environmentId)?.pages.frontier != null &&
      shelf.unloadedCount(shells) > 0);
  return (
    <Section title={<T>Chats</T>}>
      {chats.slice(0, chatLimit).map((chat) => (
        <ChatRow
          key={chat.id}
          environmentId={environmentId}
          threadId={chat.id}
          title={chat.title}
          onNavigate={onNavigate}
        />
      ))}
      {hasMore || shelf.loading || shelf.failed
        ? actionRow(
            <ChevronDownIcon className="size-4" />,
            shelf.loading
              ? gt`Loading`
              : shelf.failed
                ? gt`Could not load older threads. Retry`
                : gt`Show more`,
            () => {
              if (shelf.failed) shelf.retry();
              else setRequested(Math.min(chatLimit, chats.length) + LOOSE_CHAT_LIMIT);
            },
            { disabled: shelf.loading },
          )
        : chats.length === 0
          ? emptyNote(<T>No chats outside a project.</T>)
          : null}
    </Section>
  );
}

function RootView({
  target,
  cases,
  casesLoading,
  more,
  onNavigate,
}: {
  readonly target: PlanaSidebarTarget;
  readonly cases: ReadonlyArray<ProjectCase>;
  readonly casesLoading: boolean;
  readonly more: ReactNode;
  readonly onNavigate: () => void;
}) {
  const { environmentId, app } = target;
  const gt = useGT();
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [saving, setSaving] = useState(false);
  const [createFailed, setCreateFailed] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const properties = useAppItems(target, `${app.id}.properties.list`, EMPTY_ARGS, decodeProperties);
  const closed = useAppItems(
    showClosed ? target : null,
    `${app.id}.cases.list`,
    CLOSED_PROJECTS,
    decodeProjectCases,
  );

  const openProject = (project: ProjectCase) => {
    appAtomRegistry.set(planaSidebarView(environmentId, app.id), openProjectView(project));
    if (!canOperate) return;
    onNavigate();
    void router.navigate({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId, pageTool: app.showCaseTool },
      search: { args: { desk: project.desk, key: project.key } },
    });
  };

  const renderProjectRows = (
    list: ReadonlyArray<ProjectCase>,
    loading: boolean,
    moreNode: ReactNode,
    empty: ReactNode,
  ) => (
    <>
      {list.map((project) => {
        const count = project.properties?.length ?? 0;
        return (
          <SidebarMenuItem key={JSON.stringify([project.desk, project.key])}>
            <SidebarMenuButton size="sm" onClick={() => openProject(project)}>
              <FolderIcon className="size-4" />
              <span className="min-w-0 flex-1 truncate">{project.title}</span>
              <span aria-hidden className="shrink-0 text-muted-foreground text-xs">
                {count}
              </span>
              <span className="sr-only">
                {gt`${plural({ count }, { one: part`${{ count }} property`, other: part`${{ count }} properties` })}`}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
      {moreNode}
      {list.length === 0 && !loading ? emptyNote(empty) : null}
    </>
  );

  const closeDialog = () => {
    setCreating(false);
    setNewName("");
    setCreateFailed(false);
  };

  const submitProject = async () => {
    if (saving || !newName.trim()) return;
    setSaving(true);
    setCreateFailed(false);
    const project = await createBlankProject(appAtomRegistry, environmentId, app, newName.trim());
    setSaving(false);
    if (!project) return setCreateFailed(true);
    closeDialog();
    openProject(project);
  };

  return (
    <>
      {creating ? (
        <Dialog open onOpenChange={(open) => !open && !saving && closeDialog()}>
          <DialogPopup showCloseButton={!saving}>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submitProject();
              }}
            >
              <DialogHeader>
                <DialogTitle>
                  <T>New project</T>
                </DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <Input
                  aria-label={gt`Project name`}
                  placeholder={gt`Project name`}
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  disabled={saving}
                  required
                />
                {createFailed ? (
                  <p role="alert" className="mt-2 text-destructive text-sm">
                    <T>Could not create project.</T>
                  </p>
                ) : null}
              </DialogPanel>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={saving} onClick={closeDialog}>
                  <T>Cancel</T>
                </Button>
                <Button type="submit" disabled={saving || !newName.trim()}>
                  <T>Create</T>
                </Button>
              </DialogFooter>
            </form>
          </DialogPopup>
        </Dialog>
      ) : null}
      <Section
        title={<T>Projects</T>}
        loading={casesLoading && cases.length === 0}
        action={
          <Button
            aria-label={gt`New project`}
            size="icon-xs"
            variant="ghost"
            disabled={!canOperate}
            onClick={() => setCreating(true)}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        }
      >
        {renderProjectRows(cases, casesLoading, more, <T>No open projects.</T>)}
        {actionRow(
          showClosed ? (
            <ChevronDownIcon className="size-4" />
          ) : (
            <ChevronRightIcon className="size-4" />
          ),
          gt({ context: "projects that are closed" })`Closed`,
          () => setShowClosed(!showClosed),
          { expanded: showClosed },
        )}
        {showClosed
          ? renderProjectRows(closed.items, closed.loading, closed.more, <T>No closed projects.</T>)
          : null}
      </Section>
      <Section
        title={<T>Properties</T>}
        loading={properties.loading && properties.items.length === 0}
      >
        {properties.items.map((property) => (
          <PropertyRow
            key={property.id}
            target={target}
            property={property}
            onNavigate={onNavigate}
          />
        ))}
        {properties.more}
        {properties.items.length === 0 && !properties.loading
          ? emptyNote(<T>No properties yet.</T>)
          : null}
      </Section>
      <SidebarGroup>
        <div className="flex h-7 items-center justify-between px-2">
          <h2 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
            <T>Apps</T>
          </h2>
          <ManageAppsButton
            environmentId={environmentId}
            server={target.server}
            apps={target.apps}
            hidden={target.hidden}
          />
        </div>
        <AppPagesMenu
          apps={target.sidebarApps}
          environmentId={environmentId}
          onNavigate={onNavigate}
          layout="flat"
        />
      </SidebarGroup>
      <LooseChats
        key={environmentId}
        environmentId={environmentId}
        appId={app.id}
        onNavigate={onNavigate}
      />
    </>
  );
}

function ProjectView({
  desk,
  target,
  caseKey,
  title,
  openProject,
  casesLoading,
  onNavigate,
}: {
  readonly desk: string;
  readonly target: PlanaSidebarTarget;
  readonly caseKey: string;
  readonly title: string;
  readonly openProject: ProjectCase | undefined;
  readonly casesLoading: boolean;
  readonly onNavigate: () => void;
}) {
  const { openScratchProject } = useScratchProject();
  const { environmentId, app } = target;
  const gt = useGT();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const pageLink = useAppPageLink(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const listsLinkedThreads =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueLinkedThreads === true;
  const closedLookup = useAppItems(
    openProject === undefined && !casesLoading ? target : null,
    `${app.id}.cases.get`,
    { desk, key: caseKey },
    decodeProjectCase,
  );
  const project =
    openProject ?? closedLookup.items.find((item) => item.desk === desk && item.key === caseKey);
  const key = project ? caseIssueKey(app.id, project) : null;
  const deskProject = key ? target.deskProjects?.get(key.scope) : undefined;
  const linked = useEnvironmentQuery(
    key && listsLinkedThreads
      ? issueEnvironment.linkedThreads({ environmentId, input: key })
      : null,
  ).data;
  const shells = useQuietThreadShells();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const chats = key
    ? projectChats({
        shells,
        environmentId,
        key,
        linked: visibleLinkedThreads(
          linked?.threads ?? NO_LINKED_THREADS,
          environmentId,
          loadedThreadRefs,
          hiddenKeys,
          hidingAnywhere,
        ),
      })
    : [];
  const files = useAppItems(target, `${app.id}.files.list`, { desk, caseKey }, decodeProjectFiles);
  const properties = project?.properties ?? [];
  const projectApps = target.sidebarApps.flatMap((other) =>
    other.pages.filter((page) => page.pageTool === other.projectTool),
  );

  const openFile = (file: ProjectFileRow) => {
    // Web pre-opens a blank tab during the click so popup blockers allow navigation after await;
    // Electron denies blank popups and forwards only real https URLs to the system browser.
    const tab = typeof window.desktopBridge === "undefined" ? window.open("", "_blank") : null;
    if (tab !== null) tab.opener = null;
    void presignProjectFile(appAtomRegistry, {
      environmentId,
      pageTool: app.showCaseTool,
      name: `${app.id}.files.presign`,
      desk,
      caseKey,
      key: file.key,
    }).then((url) => {
      const safe = safeHttpsUrl(url);
      if (!safe) {
        tab?.close();
        toastManager.add({ type: "error", title: gt`Could not open file.` });
        return;
      }
      if (tab !== null) tab.location.href = safe;
      else window.open(safe, "_blank", "noopener,noreferrer");
    });
  };

  const startChat = async () => {
    if (!project || !key || !target.deskProjects || deskProject === null) return;
    let workspace = deskProject;
    if (!workspace) {
      const scratch = await openScratchProject(environmentId);
      if (!scratch) return;
      workspace = scopeProjectRef(environmentId, scratch.id);
    }
    onNavigate();
    const started = await handleNewThread(workspace);
    if (started === null) return;
    caseLinks.request(appAtomRegistry, {
      threadRef: scopeThreadRef(environmentId, started.threadId),
      projectId: workspace.projectId,
      key,
      url:
        project.url ??
        new URL(
          router.buildLocation({
            to: "/$environmentId/pages/$pageTool",
            params: { environmentId, pageTool: app.showCaseTool },
            search: { args: { desk: project.desk, key: project.key } },
          }).href,
          window.location.origin,
        ).href,
      displayKey: caseDisplayKey(project),
      title: project.title,
    });
  };

  const filesNotice = files.loading ? (
    <T>Loading…</T>
  ) : files.unavailable ? (
    <T>Could not load files.</T>
  ) : files.unconfigured ? (
    <T>File storage is not connected.</T>
  ) : files.items.length === 0 ? (
    <T>No files yet.</T>
  ) : null;

  return (
    <>
      <SidebarGroup>
        <SidebarMenu>
          {actionRow(<ArrowLeftIcon className="size-4" />, gt`All projects`, () => {
            appAtomRegistry.set(planaSidebarView(environmentId, app.id), ROOT_VIEW);
            if (canOperate && app.overviewTool) {
              onNavigate();
              void router.navigate({
                to: "/$environmentId/pages/$pageTool",
                params: { environmentId, pageTool: app.overviewTool },
                search: {},
              });
            }
          })}
        </SidebarMenu>
        <div className="flex flex-col items-start gap-1 px-2 pt-1.5 pb-2">
          <span className="font-semibold text-sm leading-tight">{project?.title ?? title}</span>
          <span className="text-muted-foreground text-xs">
            {gt`${plural(
              { count: properties.length },
              {
                one: part`Project · ${{ count: properties.length }} property`,
                other: part`Project · ${{ count: properties.length }} properties`,
              },
            )}`}
          </span>
          {project ? (
            <Badge size="sm" variant={project.state.category === "open" ? "info" : "secondary"}>
              {project.state.displayName ?? project.state.name}
            </Badge>
          ) : null}
        </div>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              {...pageLink(app.showCaseTool, onNavigate, { args: { desk, key: caseKey } })}
            >
              <LayoutDashboardIcon className="size-4" />
              <span className="min-w-0 flex-1 truncate">{gt`Overview`}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
      <Section title={<T>Chats</T>}>
        {chats.map((chat) => (
          <ChatRow
            key={chat.id}
            environmentId={environmentId}
            threadId={chat.id}
            title={chat.title}
            onNavigate={onNavigate}
          />
        ))}
        {actionRow(<PlusIcon className="size-4" />, gt`New chat`, () => void startChat(), {
          disabled: !canOperate || !key || !target.deskProjects || deskProject === null,
        })}
        {canOperate && key && deskProject === null
          ? emptyNote(gt`Link ${{ desk: key.scope }} to one workspace in Settings to start a chat.`)
          : null}
      </Section>
      <Section title={<T>Properties</T>}>
        {properties.map((property) => (
          <PropertyRow
            key={property.id}
            target={target}
            property={property}
            onNavigate={() => {
              if (project)
                appAtomRegistry.set(
                  planaSidebarView(environmentId, app.id),
                  openProjectView(project),
                );
              onNavigate();
            }}
          />
        ))}
        {properties.length === 0 ? emptyNote(<T>No linked properties.</T>) : null}
      </Section>
      <Section title={<T>Files</T>}>
        {filesNotice ? emptyNote(filesNotice) : null}
        {files.items.map((file) => (
          <SidebarMenuItem key={file.key}>
            <SidebarMenuButton
              size="sm"
              title={file.name}
              disabled={!canOperate}
              onClick={() => openFile(file)}
            >
              <FileIcon className="size-4" />
              <span className="min-w-0 flex-1 truncate">{file.name}</span>
              <span className="shrink-0 text-muted-foreground text-xs">
                {file.source === "outputs"
                  ? gt({ context: "file tag: made by the agent" })`Agent`
                  : gt({ context: "file tag: uploaded by the customer" })`Upload`}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
        {files.more}
      </Section>
      {projectApps.length > 0 ? (
        <Section title={<T>Apps</T>}>
          {projectApps.map((page) => (
            <SidebarMenuItem key={page.pageTool}>
              <SidebarMenuButton
                size="sm"
                {...pageLink(page.pageTool, onNavigate, {
                  args: { project: { app: app.id, desk, key: caseKey } },
                })}
              >
                <AppWindowIcon className="size-4" />
                <span className="min-w-0 flex-1 truncate">
                  {formatAppPageTitle(page.title, page.pageTool)}
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </Section>
      ) : null}
    </>
  );
}

export function PlanaDrafts(props: ComponentProps<typeof SidebarDraftBlock>) {
  const pending = useAtomValue(caseLinks.pending);
  const gt = useGT();
  return (
    <SidebarGroup>
      <ul>
        <SidebarDraftBlock
          {...props}
          draftLabel={(session) => {
            const project = findPendingLink(
              pending,
              session.environmentId,
              session.threadId,
              session.projectId,
            );
            return project ? `${project.displayKey} ${project.title}` : gt`No project`;
          }}
        />
      </ul>
    </SidebarGroup>
  );
}

function useProjectView(target: PlanaSidebarTarget) {
  const { environmentId, app } = target;
  const selected = useAtomValue(planaSidebarView(environmentId, app.id));
  const route = useThreadRouteTarget();
  const thread = useQuietThreadShell(route?.kind === "server" ? route.threadRef : null);
  const draft = useComposerDraftStore((state) =>
    route?.kind === "draft" ? state.getDraftSession(route.draftId) : null,
  );
  const pending = useAtomValue(caseLinks.pending);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!canOperate || !app.overviewTool) return selected;
  if (thread?.environmentId === environmentId) {
    const link = linkedCase(thread, app.id);
    const scope = link && parseExecutorDeskScope(link.scope);
    if (link && scope)
      return openProjectView({ desk: scope.desk, key: link.key, title: link.title });
    return ROOT_VIEW;
  }
  if (draft?.environmentId === environmentId) {
    const link = findPendingLink(pending, environmentId, draft.threadId, draft.projectId);
    const scope = link && parseExecutorDeskScope(link.key.scope);
    if (link && scope?.app === app.id)
      return openProjectView({ desk: scope.desk, key: link.key.key, title: link.title });
    return ROOT_VIEW;
  }
  return selected;
}

function LoadedProjectSidebar({
  target,
  onNavigate,
}: {
  readonly target: PlanaSidebarTarget;
  readonly onNavigate: () => void;
}) {
  useAtomValue(caseLinks.watcher);
  const view = useProjectView(target);
  const cases = useAppItems(
    target,
    `${target.app.id}.cases.list`,
    OPEN_PROJECTS,
    decodeProjectCases,
  );
  if (view._tag === "project") {
    return (
      <ProjectView
        desk={view.desk}
        target={target}
        caseKey={view.caseKey}
        title={view.title}
        openProject={cases.items.find((p) => p.desk === view.desk && p.key === view.caseKey)}
        casesLoading={cases.loading}
        onNavigate={onNavigate}
      />
    );
  }
  return (
    <RootView
      target={target}
      cases={cases.items}
      casesLoading={cases.loading}
      more={cases.more}
      onNavigate={onNavigate}
    />
  );
}

export function PlanaProjectSidebar({
  target,
  onNavigate,
}: {
  readonly target: PlanaSidebarTarget | PendingCatalog;
  readonly onNavigate: () => void;
}): ReactNode {
  if (target.app !== null) return <LoadedProjectSidebar target={target} onNavigate={onNavigate} />;
  return (
    <>
      {target.loading ? (
        <div role="status" className="flex flex-col gap-2">
          <Section title={<T>Projects</T>} loading />
          <Section title={<T>Properties</T>} loading />
          <Section title={<T>Apps</T>} loading />
        </div>
      ) : (
        <McpAppPagesSidebarGroup
          catalogOnly={target.catalogOnly === true}
          onNavigate={onNavigate}
        />
      )}
      <LooseChats
        key={target.environmentId}
        environmentId={target.environmentId}
        appId={null}
        onNavigate={onNavigate}
      />
    </>
  );
}
