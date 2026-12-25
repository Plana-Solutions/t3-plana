import * as Schema from "effect/Schema";
import { localDocumentsEnabled, DocumentSidebar } from "./localDocuments/LocalDocumentsButton";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { usePlanaAuth } from "../auth/planaAuthClient";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  PLANA_SHARED_CHATS,
  PlanaSharedChat,
  executorDeskScope,
  parseExecutorDeskScope,
  type EnvironmentId,
  type McpAppPagesApp,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { Link, useRouter } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import {
  AppWindowIcon,
  ArrowLeftIcon,
  Building2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  MessageSquareIcon,
  PlusIcon,
} from "lucide-react";
import { use, useId, useLayoutEffect, useState, type ComponentProps, type ReactNode } from "react";

import { BackgroundThreadContext } from "../components/chat/backgroundThread";
import { Alert, AlertDescription } from "../components/ui/alert";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogPanel,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import { requestConfirmDialog } from "../confirmDialog";
import { toastManager } from "../components/ui/toast";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useThreadActions } from "../hooks/useThreadActions";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ThreadRenameInput } from "../components/sidebar/SidebarThreadRow";
import { SidebarSection } from "../components/sidebar/SidebarSection";
import { SidebarDraftBlock } from "../components/sidebar/SidebarDraftBlock";
import { useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { usePrimaryUiSurfaces } from "../uiSurfaces";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { Skeleton } from "../components/ui/skeleton";
import {
  AppPagesMenu,
  prefetchAppPage,
  useAppPageLink,
  ManageAppsButton,
  McpAppPagesSidebarGroup,
} from "../mcpAppPages/McpAppPagesSidebarGroup";
import { formatAppPageTitle } from "../mcpAppPages/pageLabels";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useHiddenThreadKeys,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { issueEnvironment } from "../state/issues";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { ProjectPropertyAction, PropertyDialog } from "./ProjectPropertyAction";
import { usePropertyChat } from "./usePropertyChat";
import { FolderImport } from "./FolderImport";
import {
  OPEN_PROJECTS,
  startingProjectChat,
  planaDeskProjects,
  projectChatTarget,
  selectedProject,
  beginProjectNavigation,
  startProjectChat,
} from "./projectChat";
import {
  isExecutorAppLink,
  linkedCase,
  caseIssueKey,
  decodeProjectCase,
  decodeProjectCases,
  decodeProperties,
  findPropertyApp,
  looseChats,
  openProjectView,
  projectChats,
  ROOT_VIEW,
  type ProjectCase,
  type PropertyApp,
  type PropertySelection,
  isReadOnlyPageTool,
} from "./projectSidebar.logic";
import {
  appTool,
  documentApp,
  documentLibraryTool,
  hasDocumentLibrary,
  showMoreItems,
  createBlankProject,
  saveProperty,
  changeProject,
  type ProjectLifecycleChange,
  caseLinks,
  planaCatalog,
  planaCatalogFor,
  planaSidebarView,
  projectCaseRead,
} from "./projectSidebarState";
import {
  readCachedSidebarTool,
  sidebarCacheKey,
  useCacheSidebarCatalog,
  useCacheSidebarValue,
} from "./sidebarCache";

const NO_LINKED_THREADS: ReadonlyArray<never> = [];
const LOOSE_CHAT_LIMIT = 20;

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

export function usePlanaSidebar(): PlanaSidebarTarget | PendingCatalog | null {
  const catalog = useAtomValue(planaCatalog);
  useCacheSidebarCatalog(catalog?.environmentId, catalog?.livePages, catalog?.hidden);
  const deskProjects = useAtomValue(planaDeskProjects);
  if (!catalog?.app) return catalog;
  const { environmentId, pages, hidden, shown, app } = catalog;
  return {
    environmentId,
    app,
    sidebarApps: shown.map((other) =>
      other.id === app.id
        ? {
            ...other,
            rows: other.rows.filter(
              (row) =>
                row.action === "create" ||
                (row.pageTool !== app.showCaseTool && row.pageTool !== app.showPropertyTool),
            ),
            pages: other.pages.filter((page) => page.pageTool !== app.overviewTool),
          }
        : other,
    ),
    apps: pages.apps,
    hidden,
    server: pages.server,
    deskProjects,
  };
}

export function usePlanaChat(thread: EnvironmentThreadShell | undefined) {
  const gt = useGT();
  const target = useAtomValue(planaCatalog);
  const pending = useAtomValue(caseLinks.pending);
  const appId = target?.app?.id ?? null;
  const draft =
    thread &&
    pending.find(
      ({ link }) =>
        link.threadRef.environmentId === thread.environmentId &&
        link.threadRef.threadId === thread.id &&
        link.projectId === thread.projectId &&
        isExecutorAppLink(link.key, null),
    )?.link;
  const links = thread?.issues?.filter((link) => isExecutorAppLink(link, null));
  const catalog = useAtomValue(
    thread && (links?.length || draft) && thread.environmentId !== target?.environmentId
      ? planaCatalogFor(thread.environmentId)
      : planaCatalog,
  );
  const project =
    linkedCase(links, catalog?.app?.id ?? null) ?? (draft && { ...draft, ...draft.key });
  const scope = project && parseExecutorDeskScope(project.scope);
  const background = use(BackgroundThreadContext);
  const environmentId =
    thread && target?.environmentId === thread.environmentId && target.app
      ? target.environmentId
      : null;
  const canOperate = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const desk = scope?.app === appId ? scope?.desk : undefined;
  const key = project?.key;
  const title = project?.title;
  const starting = useAtomValue(startingProjectChat) > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- projectSidebarState retains the foreground chat's selection when a property chip leaves the chat route
  useLayoutEffect(() => {
    if (background || !environmentId || !appId || !canOperate) return;
    if (starting) return;
    appAtomRegistry.set(
      planaSidebarView(environmentId, appId),
      desk && key && title !== undefined ? openProjectView({ desk, key, title }) : ROOT_VIEW,
    );
  }, [background, environmentId, appId, canOperate, desk, key, title, starting]);
  const app =
    scope && catalog?.app && scope.app !== catalog.app.id
      ? findPropertyApp(catalog.shown, scope.app)
      : catalog?.app;
  const projects = useEnvironmentQuery(
    project && app && scope && catalog && thread?.environmentId === catalog.environmentId
      ? projectCaseRead(catalog.environmentId, app, scope.desk, project.key)
      : null,
  );

  if (!catalog || !thread || catalog.environmentId !== thread.environmentId)
    return draft ? { title: draft.title, sendBlock: gt`Unavailable` } : null;
  if (!project) return { title: null };
  const matchesProject = (item: ProjectCase) =>
    item.key === project.key &&
    app != null &&
    executorDeskScope(app.id, item.desk) === project.scope;
  const fetched = app
    ? decodeProjectCase(projects.data?.structuredContent).find(matchesProject)
    : undefined;
  const loading = app ? projects.isPending : catalog.loading;
  // Use the cached open-project list for presentation only; keep draft sending blocked until
  // the authoritative `cases.get` response confirms the project has not been deleted.
  const fallback =
    !background && !fetched && loading && app
      ? decodeProjectCases(
          readCachedSidebarTool(
            sidebarCacheKey(catalog.environmentId, `${app.id}.cases.list`, OPEN_PROJECTS),
          ),
        ).find(matchesProject)
      : undefined;
  const current = fetched ?? fallback;
  const sendBlock = loading ? gt`Loading…` : fetched && !fetched.deletedAt ? null : gt`Unavailable`;
  return {
    title: `${project.displayKey} ${current?.title ?? project.title}`,
    sendBlock,
    retryRow:
      !current && !loading && app && scope?.app === app.id ? (
        <div className="flex items-center justify-center gap-2 py-2 text-sm">
          {sendBlock}
          <Button variant="outline" size="compact" onClick={projects.refresh}>{gt`Retry`}</Button>
        </div>
      ) : null,
    details: canOperate && app && current && !current.deletedAt ? { app, project: current } : null,
  };
}

function EmptyRow(props: { readonly children: ReactNode }) {
  return <p className="px-2 py-1 text-muted-foreground text-xs">{props.children}</p>;
}

function useRowMenu() {
  const [open, onOpenChange] = useState(false);
  return {
    menu: { open, onOpenChange },
    onContextMenu(event: React.MouseEvent) {
      // React bubbles events from portaled dialogs opened by the row.
      if (!event.currentTarget.contains(event.target as Node)) return;
      if (!event.currentTarget.querySelector('button[aria-haspopup="menu"]:enabled')) return;
      event.preventDefault();
      onOpenChange(true);
    },
  };
}

function RowMenu({
  menu,
  label,
  disabled,
  children,
}: {
  readonly menu: ReturnType<typeof useRowMenu>["menu"];
  readonly label: string;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="shrink-0 pointer-fine:opacity-0 group-hover/menu-item:opacity-100 group-focus-within/menu-item:opacity-100 has-[[data-popup-open]]:opacity-100">
      <Menu open={menu.open} onOpenChange={menu.onOpenChange}>
        <MenuTrigger
          render={<Button size="icon-xs" variant="ghost" />}
          aria-label={label}
          disabled={disabled ?? false}
        >
          <EllipsisIcon className="size-4" />
        </MenuTrigger>
        <MenuPopup align="end">{children}</MenuPopup>
      </Menu>
    </div>
  );
}

function PageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
  readonly icon: ReactNode;
  readonly label: string;
  readonly action?: ReactNode;
  readonly onContextMenu?: React.MouseEventHandler | undefined;
  readonly detail?: string | undefined;
  readonly onClick?: () => void;
}) {
  const link = useAppPageLink(props.environmentId);
  const target = link(
    props.pageTool,
    props.onClick,
    props.args === undefined ? {} : { args: props.args },
  );
  const prefetch = () => {
    if (target.disabled || target.isActive) return;
    prefetchAppPage(props.readOnly, {
      environmentId: props.environmentId,
      pageTool: props.pageTool,
      ...(props.args === undefined ? {} : { arguments: props.args }),
    });
  };
  return (
    <SidebarMenuItem
      onContextMenu={props.onContextMenu}
      className={props.action ? "flex items-center" : undefined}
    >
      <SidebarMenuButton size="sm" {...target} onFocus={prefetch} onPointerEnter={prefetch}>
        {props.icon}
        <span className="min-w-0 flex-1 truncate">{props.label}</span>
        {props.detail === undefined ? null : (
          <span className="max-w-[45%] truncate text-muted-foreground text-xs">{props.detail}</span>
        )}
      </SidebarMenuButton>
      {props.action}
    </SidebarMenuItem>
  );
}

type Chat = Pick<ReturnType<typeof looseChats>[number], "id" | "title">;

function useChatActions(environmentId: EnvironmentId) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { confirmAndDeleteThread } = useThreadActions();
  const update = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  if (!canOperate) return null;
  return {
    async rename(chat: Chat, value: string) {
      const title = value.trim();
      if (!title) {
        toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
        return;
      }
      if (title === chat.title) return;
      const result = await update({ environmentId, input: { threadId: chat.id, title } });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        toastManager.add({ type: "error", title: gt`Failed to rename thread` });
      }
    },
    async remove(chat: Chat) {
      const result = await confirmAndDeleteThread(
        scopeThreadRef(environmentId, chat.id),
        chat.title,
        { alwaysConfirm: true },
      );
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        toastManager.add({ type: "error", title: gt`Failed to delete thread` });
      }
    },
  };
}

function ChatRow(props: {
  readonly environmentId: EnvironmentId;
  readonly chat: Chat;
  readonly actions: ReturnType<typeof useChatActions>;
  readonly onNavigate: () => void;
}) {
  const { chat, actions } = props;
  const row = useRowMenu();
  const gt = useGT();
  const [editing, setEditing] = useState<string | null>(null);
  if (editing !== null && actions) {
    return (
      <SidebarMenuItem className="flex h-7 items-center">
        <ThreadRenameInput
          title={editing}
          onTitleChange={setEditing}
          onCancel={() => setEditing(null)}
          onCommit={() => {
            setEditing(null);
            void actions.rename(chat, editing);
          }}
        />
      </SidebarMenuItem>
    );
  }
  return (
    <SidebarMenuItem
      className="flex items-center"
      onContextMenu={actions ? row.onContextMenu : undefined}
    >
      <SidebarMenuButton
        size="sm"
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: props.environmentId, threadId: chat.id }}
            preload="intent"
            activeOptions={{ exact: true, includeSearch: false }}
            activeProps={{ "data-active": true }}
            onClick={props.onNavigate}
          />
        }
      >
        <MessageSquareIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
      </SidebarMenuButton>
      {actions && (
        <RowMenu menu={row.menu} label={gt`Thread actions for ${{ title: chat.title }}`}>
          <MenuItem onClick={() => setEditing(chat.title)}>{gt`Rename`}</MenuItem>
          <MenuSeparator />
          <MenuItem variant="destructive" onClick={() => void actions.remove(chat)}>{gt({
            context: "verb, delete the thread",
          })`Delete`}</MenuItem>
        </RowMenu>
      )}
    </SidebarMenuItem>
  );
}

function ActionRow(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly onClick: () => void;
  readonly onPrefetch?: () => void;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        disabled={props.disabled}
        aria-expanded={props.expanded}
        onClick={props.onClick}
        onFocus={props.onPrefetch}
        onPointerEnter={props.onPrefetch}
      >
        {props.icon}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{props.label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function browserDocuments(
  target: PlanaSidebarTarget,
  canOpen: boolean,
  onNavigate: () => void,
  project?: Pick<ProjectCase, "desk" | "key" | "title">,
) {
  if (!localDocumentsEnabled || !canOpen || documentApp(target.apps)) return null;
  const library = target.apps.find(hasDocumentLibrary);
  if (library && target.hidden.includes(library.id)) return null;
  return {
    pageTool: library ? documentLibraryTool(library) : null,
    item: (
      <DocumentSidebar
        environmentId={target.environmentId}
        project={project && { app: target.app.id, ...project }}
        onNavigate={onNavigate}
      />
    ),
  };
}

function ProjectApps(props: {
  readonly title: string;
  readonly target: PlanaSidebarTarget;
  readonly desk: string;
  readonly caseKey: string;
  readonly onNavigate: () => void;
}) {
  const { target } = props;
  const canOpenPages = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const documents = browserDocuments(target, canOpenPages, props.onNavigate, {
    desk: props.desk,
    key: props.caseKey,
    title: props.title,
  });
  const pages = target.sidebarApps.flatMap((app) =>
    app.pages.filter(
      (page) => page.pageTool === app.projectTool && page.pageTool !== documents?.pageTool,
    ),
  );
  if (pages.length === 0 && !documents) return null;
  const project = { app: target.app.id, desk: props.desk, key: props.caseKey };
  return (
    <SidebarSection section="project-apps" title={<T>Apps</T>}>
      <SidebarMenu>
        {pages.map((page) => (
          <PageRow
            key={page.pageTool}
            environmentId={target.environmentId}
            pageTool={page.pageTool}
            args={{ project }}
            readOnly={page.readOnly === true}
            icon={<AppWindowIcon className="size-4" />}
            label={formatAppPageTitle(page.title, page.pageTool)}
            onClick={props.onNavigate}
          />
        ))}
        {documents?.item}
      </SidebarMenu>
    </SidebarSection>
  );
}

function AppsSection(props: {
  readonly target: PlanaSidebarTarget;
  readonly onNavigate: () => void;
}) {
  const { environmentId } = props.target;
  const canOpenPages = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const documents = browserDocuments(props.target, canOpenPages, props.onNavigate);
  return (
    <SidebarSection
      section="apps"
      title={<T>Apps</T>}
      action={
        <ManageAppsButton
          environmentId={environmentId}
          server={props.target.server}
          apps={props.target.apps}
          hidden={props.target.hidden}
        />
      }
    >
      <AppPagesMenu
        environmentId={environmentId}
        apps={
          documents?.pageTool
            ? props.target.sidebarApps.map((app) => ({
                ...app,
                pages: app.pages.filter((page) => page.pageTool !== documents.pageTool),
              }))
            : props.target.sidebarApps
        }
        onNavigate={props.onNavigate}
        layout="flat"
      >
        {documents?.item}
        {canOpenPages && <FolderImport environmentId={environmentId} app={props.target.app.id} />}
      </AppPagesMenu>
    </SidebarSection>
  );
}

function useAppItems<A>(
  target: PlanaSidebarTarget,
  name: string,
  args: Readonly<Record<string, unknown>>,
  decode: (structured: unknown) => ReadonlyArray<A>,
) {
  const gt = useGT();
  const result = useAtomValue(appTool(target.environmentId, target.app.showCaseTool, name, args));
  const livePage = AsyncResult.getOrElse(result, () => null);
  const loading = AsyncResult.isInitial(result) || result.waiting;
  const cacheKey = sidebarCacheKey(target.environmentId, name, args);
  useCacheSidebarValue(cacheKey, livePage);
  const page = livePage ?? (loading ? readCachedSidebarTool(cacheKey) : null);
  const more = page && typeof page === "object" && "nextCursor" in page && page.nextCursor;
  return {
    page,
    items: decode(page),
    loading: loading && page === null,
    unavailable: !loading && !page,
    more: more
      ? {
          icon: <ChevronDownIcon className="size-4" />,
          label: gt`Show more`,
          disabled: result.waiting,
          onClick: () =>
            showMoreItems(
              appAtomRegistry,
              target.environmentId,
              target.app.showCaseTool,
              name,
              args,
            ),
        }
      : null,
  };
}

function ProjectRow(props: {
  readonly project: ProjectCase;
  readonly onOpen: (project: ProjectCase) => void;
}) {
  const { project } = props;
  const gt = useGT();
  const count = project.properties?.length ?? 0;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton size="sm" onClick={() => props.onOpen(project)}>
        <FolderIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{project.title}</span>
        <span aria-hidden className="shrink-0 text-muted-foreground text-xs">
          {count}
        </span>
        <span className="sr-only">
          {gt`${plural(
            { count },
            {
              one: part`${{ count }} property`,
              other: part`${{ count }} properties`,
            },
          )}`}
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ClosedProjects(props: {
  readonly target: PlanaSidebarTarget;
  readonly onOpen: (project: ProjectCase) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const projects = useAppItems(
    props.target,
    `${props.target.app.id}.cases.list`,
    { state: "closed", limit: OPEN_PROJECTS.limit },
    decodeProjectCases,
  );
  if (!projects.items.length) return null;
  return (
    <>
      <ActionRow
        icon={
          expanded ? (
            <ChevronDownIcon className="size-4" />
          ) : (
            <ChevronRightIcon className="size-4" />
          )
        }
        label={gt({ context: "projects that are closed" })`Closed`}
        expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      />
      {expanded &&
        projects.items.map((project) => (
          <ProjectRow
            key={JSON.stringify([project.desk, project.key])}
            project={project}
            onOpen={props.onOpen}
          />
        ))}
      {expanded && projects.more && <ActionRow {...projects.more} />}
    </>
  );
}

function useOpenProject(
  { environmentId, app, deskProjects }: PlanaSidebarTarget,
  canOperate: boolean,
  onNavigate?: () => void,
) {
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  return async (project: ProjectCase) => {
    appAtomRegistry.set(planaSidebarView(environmentId, app.id), openProjectView(project));
    if (!canOperate) return;
    const isCurrent = beginProjectNavigation(router, environmentId, app.id);
    onNavigate?.();
    const chat = projectChatTarget(environmentId, app, project, deskProjects);
    if (chat) {
      const started = await startProjectChat(chat, {
        router,
        handleNewThread,
        openScratchProject,
        isCurrent,
      });
      if (started || !isCurrent()) return;
    }
    await router.navigate({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId, pageTool: app.showCaseTool },
      search: { args: { desk: project.desk, key: project.key } },
    });
  };
}

function useCanRestore() {
  const ui = usePrimaryUiSurfaces();
  return isPlanaAuthConfigured() && ui.settingsSectionVisible("/settings/organization");
}

function usePropertyList(target: PlanaSidebarTarget, includeArchived = false) {
  const list = useAppItems(
    target,
    `${target.app.id}.properties.list`,
    includeArchived ? { includeArchived: true } : {},
    decodeProperties,
  );
  // Older property apps expose the archive state on records instead of a list flag.
  const supportsUpdates =
    list.page && typeof list.page === "object" && "supportsPropertyUpdates" in list.page
      ? list.page.supportsPropertyUpdates === true
      : list.items.some((item) => typeof item.archived === "boolean");
  return { ...list, supportsUpdates };
}

export function ProjectTrash({ target }: { readonly target: PlanaSidebarTarget }) {
  const { app } = target;
  const cases = useAppItems(target, `${app.id}.cases.list`, OPEN_PROJECTS, decodeProjectCases);
  const [expanded, setExpanded] = useState(false);
  const properties = usePropertyList(target, true);
  const supportsProjects =
    cases.page &&
    typeof cases.page === "object" &&
    "supportsProjectDeletion" in cases.page &&
    cases.page.supportsProjectDeletion === true;
  if (
    !cases.unavailable &&
    !supportsProjects &&
    !properties.supportsUpdates &&
    !properties.unavailable
  )
    return null;
  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <h2>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <T>Trash</T>
        </Button>
      </h2>
      {expanded && (
        <>
          {supportsProjects || cases.unavailable ? (
            <>
              <h3 className="mt-3 text-sm font-medium">
                <T>Projects</T>
              </h3>
              {cases.unavailable ? (
                <EmptyRow>
                  <T>Could not load projects.</T>
                </EmptyRow>
              ) : (
                <DeletedProjects target={target} />
              )}
            </>
          ) : null}
          {(properties.supportsUpdates || properties.unavailable) && (
            <>
              <h3 className="mt-3 text-sm font-medium">
                <T>Properties</T>
              </h3>
              <DeletedProperties target={target} properties={properties} />
            </>
          )}
        </>
      )}
    </section>
  );
}

function DeletedProjects({ target }: { readonly target: PlanaSidebarTarget }) {
  const { environmentId, app } = target;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openProject = useOpenProject(target, canOperate);
  const projects = useAppItems(
    target,
    `${app.id}.cases.list`,
    { state: "deleted", limit: OPEN_PROJECTS.limit },
    decodeProjectCases,
  );
  if (projects.loading) return <LoadingRows />;
  if (projects.unavailable)
    return (
      <EmptyRow>
        <T>Could not load projects.</T>
      </EmptyRow>
    );
  if (!projects.items.length)
    return (
      <EmptyRow>
        <T>No deleted projects.</T>
      </EmptyRow>
    );
  return (
    <ul className="mt-2 divide-y divide-border">
      {projects.items.map((project) => (
        <li key={JSON.stringify([project.desk, project.key])}>
          <Button variant="ghost" disabled={!canOperate} onClick={() => openProject(project)}>
            <FolderIcon />
            <span className="truncate">{project.title}</span>
          </Button>
        </li>
      ))}
      {projects.more && (
        <li>
          <Button variant="ghost" disabled={projects.more.disabled} onClick={projects.more.onClick}>
            {projects.more.label}
          </Button>
        </li>
      )}
    </ul>
  );
}

function DeletedProperties({
  target,
  properties,
}: {
  readonly target: PlanaSidebarTarget;
  readonly properties: ReturnType<typeof usePropertyList>;
}) {
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  if (properties.unavailable)
    return (
      <EmptyRow>
        <T>Could not load properties.</T>
      </EmptyRow>
    );
  const deleted = properties.items.filter((item) => item.archived);
  return (
    <>
      {deleted.length > 0 && (
        <ul className="divide-y divide-border">
          {deleted.map((property) => (
            <li key={property.id} className="flex items-center justify-between gap-2 py-1">
              <span className="min-w-0 truncate text-sm">{property.title}</span>
              {canOperate && <RestoreProperty target={target} property={property} />}
            </li>
          ))}
        </ul>
      )}
      {!deleted.length && properties.more && (
        <EmptyRow>
          <T>Load more to look for deleted properties.</T>
        </EmptyRow>
      )}
      {!deleted.length && !properties.more && (
        <EmptyRow>
          <T>No deleted properties.</T>
        </EmptyRow>
      )}
      {properties.more && (
        <Button
          variant="ghost"
          disabled={properties.more.disabled}
          onClick={properties.more.onClick}
        >
          {properties.more.label}
        </Button>
      )}
    </>
  );
}

function usePropertyArchive(
  target: PlanaSidebarTarget,
  property: PropertySelection,
  archived: boolean,
) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const toggleArchive = async () => {
    if (saving) return;
    if (
      !archived &&
      !(await requestConfirmDialog(
        [
          gt`Delete property?`,
          property.title,
          gt`This property will be removed for everyone in your organization. You can restore it in Settings → Organization → Trash.`,
        ].join("\n\n"),
        { variant: "destructive" },
      ))
    )
      return;
    setSaving(true);
    const ok = await saveProperty(appAtomRegistry, target.environmentId, target.app, {
      id: property.id,
      archived: !archived,
    });
    setSaving(false);
    if (!ok) toastManager.add({ type: "error", title: gt`Could not update property.` });
  };
  return { saving, toggleArchive };
}

function RestoreProperty({
  target,
  property,
}: {
  readonly target: PlanaSidebarTarget;
  readonly property: PropertySelection;
}) {
  const { saving, toggleArchive } = usePropertyArchive(target, property, true);
  return (
    <Button size="xs" variant="outline" disabled={saving} onClick={() => void toggleArchive()}>
      <T>Restore property</T>
    </Button>
  );
}

function propertyReference(
  { environmentId, app }: PlanaSidebarTarget,
  property: PropertySelection,
) {
  return mcpAppResourceContextRecord(
    {
      environmentId,
      appId: app.id,
      pageTool: app.showPropertyTool,
      arguments: { id: property.id },
      ...(property.modelContext ? { modelContext: property.modelContext } : {}),
    },
    property.title,
  );
}

function PropertyRow({
  supportsUpdates,
  target,
  property,
  project,
  onNavigate,
}: {
  target: PlanaSidebarTarget;
  project?: ProjectCase | undefined;
  supportsUpdates: boolean;
  property: PropertySelection & { readonly subtitle?: string | null | undefined };
  onNavigate: () => void;
}) {
  const gt = useGT();
  const route = useThreadRouteTarget();
  const { environmentId, app } = target;
  const ref = propertyReference(target, property);
  const draft = useComposerDraftStore((state) => {
    if (route?.kind === "server" && route.threadRef.environmentId === environmentId)
      return route.threadRef;
    if (
      route?.kind === "draft" &&
      state.getDraftSession(route.draftId)?.environmentId === environmentId
    )
      return route.draftId;
    return null;
  });
  const attached = useComposerDraftStore(
    (state) =>
      draft !== null &&
      state.getComposerDraft(draft)?.environmentContexts.some((r) => r.contextId === ref.contextId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const row = useRowMenu();
  const [dialog, setDialog] = useState<"rename" | "unlink" | null>(null);
  const { saving, toggleArchive } = usePropertyArchive(target, property, false);
  const editable = canOperate && !project?.deletedAt;
  const canRestore = useCanRestore();
  const showMenu =
    (editable && (supportsUpdates || project?.supportsPropertyLinks)) ||
    (canOperate && draft !== null);
  return (
    <>
      <PageRow
        environmentId={environmentId}
        pageTool={app.showPropertyTool}
        args={ref.arguments}
        readOnly={isReadOnlyPageTool(target.apps, app.showPropertyTool)}
        icon={<Building2Icon className="size-4" />}
        label={property.title}
        detail={property.subtitle ?? undefined}
        onClick={onNavigate}
        onContextMenu={showMenu && !saving ? row.onContextMenu : undefined}
        action={
          showMenu && (
            <RowMenu
              menu={row.menu}
              label={gt`Property actions` + " · " + property.title}
              disabled={saving}
            >
              {draft !== null && (
                <MenuItem
                  disabled={!!attached}
                  onClick={() => {
                    useComposerDraftStore.getState().addEnvironmentContexts(draft, [ref]);
                    onNavigate();
                  }}
                >{gt`Add to chat`}</MenuItem>
              )}
              {editable && (
                <>
                  {supportsUpdates && (
                    <MenuItem onClick={() => setDialog("rename")}>
                      <T>Rename</T>
                    </MenuItem>
                  )}
                  {project?.supportsPropertyLinks && (
                    <MenuItem onClick={() => setDialog("unlink")}>{gt`Unlink property`}</MenuItem>
                  )}
                  {supportsUpdates && canRestore && (
                    <>
                      <MenuSeparator />
                      <MenuItem variant="destructive" onClick={() => void toggleArchive()}>
                        <T>Delete property</T>
                      </MenuItem>
                    </>
                  )}
                </>
              )}
            </RowMenu>
          )
        }
      />
      {editable && supportsUpdates && dialog === "rename" && (
        <ItemDialog
          kind="property"
          property={property}
          target={target}
          onClose={() => setDialog(null)}
        />
      )}
      {editable && project?.supportsPropertyLinks && dialog === "unlink" && (
        <PropertyDialog
          environmentId={environmentId}
          appId={app.id}
          project={project}
          unlink={property}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}

function ItemDialog(
  props: {
    readonly target: PlanaSidebarTarget;
    readonly onClose: () => void;
    readonly onNavigate?: () => void;
  } & (
    | {
        readonly kind: "project" | "property";
        readonly project?: undefined;
        readonly property?: undefined;
        readonly onCreate: (project: ProjectCase) => void;
      }
    | { readonly kind: "project"; readonly project: ProjectCase }
    | { readonly kind: "property"; readonly property: PropertySelection }
  ),
) {
  const gt = useGT();
  const formId = useId();
  const existing = props.kind === "property" ? props.property : props.project;
  const [name, setName] = useState(existing?.title ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const property = props.kind === "property";
  const label = property ? gt`Property name or designation` : gt`Project name`;
  const { environmentId, app } = props.target;
  const startChat = usePropertyChat(environmentId);
  const designation = name.trim();
  const prompt =
    property && !existing && designation && startChat
      ? gt`Find the property “${{ designation }}” in ${{ target: props.target.server + "/" + app.id }}. Ask if the match is unclear. Create it if missing, save verified details and tell me what was saved or why it failed.`
      : null;
  const createInChat = async () => {
    if (saving || !startChat || !prompt) return;
    setSaving(true);
    setError(null);
    const outcome = await startChat(designation, prompt);
    if (typeof outcome === "string") {
      props.onClose();
      if (outcome === "opened") props.onNavigate?.();
      return;
    }
    setError(outcome.error);
    setSaving(false);
  };
  const submit = async () => {
    if (saving || !name.trim() || name.trim() === existing?.title) return;
    setSaving(true);
    setError(null);
    if (props.kind === "property") {
      if (
        await saveProperty(
          appAtomRegistry,
          environmentId,
          app,
          props.property ? { id: props.property.id, title: name.trim() } : { title: name.trim() },
        )
      )
        return props.onClose();
      setError(existing ? gt`Could not update property.` : gt`Could not create property.`);
    } else if (props.project) {
      const change = { action: "update", title: name.trim() } as const;
      if (await changeProject(appAtomRegistry, environmentId, app.id, props.project, change))
        return props.onClose();
      setError(gt`Could not update project.`);
    } else {
      const project = await createBlankProject(appAtomRegistry, environmentId, app, name.trim());
      if (project) {
        props.onClose();
        props.onCreate(project);
        return;
      }
      setError(gt`Could not create project.`);
    }
    setSaving(false);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>
            {existing ? gt`Rename` : property ? gt`New property` : gt`New project`}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Input
              aria-label={label}
              placeholder={label}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setError(null);
              }}
              disabled={saving}
              required
            />
          </form>
          {prompt && (
            <div className="flex flex-col gap-2 text-sm">
              <p className="text-muted-foreground">
                <T>The chat is private. The saved property is visible to your organization.</T>
              </p>
              <blockquote className="border-l-2 pl-3 wrap-anywhere">{prompt}</blockquote>
              <Button type="button" variant="secondary" disabled={saving} onClick={createInChat}>
                <MessageSquareIcon />
                <T>Create in chat</T>
              </Button>
            </div>
          )}
          {error ? (
            <Alert variant="error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={saving || !name.trim() || name.trim() === existing?.title}
          >
            {existing ? <T>Save changes</T> : <T>Create</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const sharedChats = Atom.family((user: string) =>
  Atom.make(
    HttpClient.get(new URL(PLANA_SHARED_CHATS, window.location.origin)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(PlanaSharedChat))),
      Effect.provide(FetchHttpClient.layer),
    ),
  ).pipe(Atom.refreshOnWindowFocus, Atom.withLabel("plana:shared-chats:" + user)),
);

export function PlanaSharedChats() {
  return isPlanaAuthConfigured() ? <SharedChats /> : null;
}

function SharedChats() {
  const { userId } = usePlanaAuth();
  return userId ? <SharedChatRows userId={userId} /> : null;
}

function SharedChatRows({ userId }: { readonly userId: string }) {
  const list = useAtomValue(sharedChats(userId));
  if (!AsyncResult.isSuccess(list) || list.value.length === 0) return null;
  return (
    <SidebarSection section="shared-chats" title={<T>Shared with me</T>}>
      <SidebarMenu>
        {list.value.map(({ shareId, owner, title }) => (
          <SidebarMenuItem key={shareId}>
            <SidebarMenuButton
              size="sm"
              aria-label={title + " · " + owner}
              render={<a href={"/guest?share=" + encodeURIComponent(shareId)} />}
            >
              <MessageSquareIcon className="size-4" />
              <span className="min-w-0 flex-1 truncate">{title}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </SidebarSection>
  );
}

function LooseChats(props: {
  readonly environmentId: EnvironmentId;
  readonly appId: string | null | undefined;
  readonly onNavigate: () => void;
}) {
  const { environmentId, appId } = props;
  const gt = useGT();
  const [requested, setRequested] = useState<number | null>(null);
  const chatLimit = requested ?? LOOSE_CHAT_LIMIT;
  const shells = useQuietThreadShells();
  const chatActions = useChatActions(environmentId);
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
    <SidebarSection section="chats" title={<T>Chats</T>}>
      <SidebarMenu>
        {chats.slice(0, chatLimit).map((chat) => (
          <ChatRow
            key={chat.id}
            environmentId={environmentId}
            chat={chat}
            actions={chatActions}
            onNavigate={props.onNavigate}
          />
        ))}
        {hasMore || shelf.loading || shelf.failed ? (
          <ActionRow
            icon={<ChevronDownIcon className="size-4" />}
            disabled={shelf.loading}
            label={
              shelf.loading
                ? gt`Loading`
                : shelf.failed
                  ? gt`Could not load older threads. Retry`
                  : gt`Show more`
            }
            onClick={() => {
              if (shelf.failed) shelf.retry();
              else setRequested(Math.min(chatLimit, chats.length) + LOOSE_CHAT_LIMIT);
            }}
          />
        ) : chats.length === 0 ? (
          <EmptyRow>
            <T>No chats outside a project.</T>
          </EmptyRow>
        ) : null}
      </SidebarMenu>
    </SidebarSection>
  );
}

function LoadingRows() {
  return (
    <div aria-hidden="true" className="space-y-0.5">
      {["w-3/5", "w-4/5", "w-1/2"].map((width) => (
        <div key={width} className={`flex h-8 items-center gap-2 px-2 ${width}`}>
          <Skeleton className="size-4" />
          <Skeleton shape="pill" className="h-2.5 flex-1" />
        </div>
      ))}
    </div>
  );
}

function RootView(props: { readonly target: PlanaSidebarTarget; readonly onNavigate: () => void }) {
  const { target } = props;
  const { environmentId, app } = target;
  const gt = useGT();
  const [creating, setCreating] = useState<"project" | "property" | null>(null);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const cases = useAppItems(target, `${app.id}.cases.list`, OPEN_PROJECTS, decodeProjectCases);
  const properties = usePropertyList(target);
  const openProject = useOpenProject(target, canOperate, props.onNavigate);
  return (
    <>
      {creating ? (
        <ItemDialog
          kind={creating}
          target={target}
          onClose={() => setCreating(null)}
          onCreate={openProject}
          onNavigate={props.onNavigate}
        />
      ) : null}
      <SidebarSection
        section="projects"
        title={<T>Projects</T>}
        action={
          <Button
            aria-label={gt`New project`}
            size="icon-xs"
            variant="ghost"
            disabled={!canOperate}
            onClick={() => setCreating("project")}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        }
      >
        {cases.loading && cases.items.length === 0 ? <LoadingRows /> : null}
        <SidebarMenu>
          {app.overviewTool ? (
            <PageRow
              environmentId={environmentId}
              pageTool={app.overviewTool}
              readOnly={isReadOnlyPageTool(target.apps, app.overviewTool)}
              icon={<AppWindowIcon className="size-4" />}
              label={gt`All projects`}
              onClick={props.onNavigate}
            />
          ) : null}
          {cases.items.map((project) => (
            <ProjectRow
              key={JSON.stringify([project.desk, project.key])}
              project={project}
              onOpen={openProject}
            />
          ))}
          {cases.more && <ActionRow {...cases.more} />}
          {cases.items.length === 0 && !cases.loading ? (
            <EmptyRow>
              <T>No open projects.</T>
            </EmptyRow>
          ) : null}
          <ClosedProjects target={target} onOpen={openProject} />
        </SidebarMenu>
      </SidebarSection>
      <SidebarSection
        section="properties"
        title={<T>Properties</T>}
        action={
          <Button
            aria-label={gt`New property`}
            title={gt`New property`}
            size="icon-xs"
            variant="ghost"
            disabled={!canOperate}
            onClick={() => setCreating("property")}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        }
      >
        {properties.loading && properties.items.length === 0 ? <LoadingRows /> : null}
        <SidebarMenu>
          {properties.items.map((property) => (
            <PropertyRow
              supportsUpdates={properties.supportsUpdates}
              key={property.id}
              target={target}
              property={property}
              onNavigate={props.onNavigate}
            />
          ))}
          {properties.more && <ActionRow {...properties.more} />}
          {properties.items.length === 0 && !properties.loading ? (
            <EmptyRow>
              <T>No properties yet.</T>
            </EmptyRow>
          ) : null}
        </SidebarMenu>
      </SidebarSection>
      <AppsSection target={target} onNavigate={props.onNavigate} />
      <PlanaSharedChats />
      <LooseChats
        key={environmentId}
        environmentId={environmentId}
        appId={app.id}
        onNavigate={props.onNavigate}
      />
    </>
  );
}

function nextProjectState(project: ProjectCase) {
  return project.state.category === "open"
    ? (project.states?.find(
        (state) => state.category === "closed" && state.closeReason === "completed",
      ) ?? project.states?.find((state) => state.category === "closed" && !state.closeReason))
    : project.states?.find((state) => state.category === "open");
}

function ProjectActions({
  target,
  project,
  onDeleted,
  menu,
}: {
  readonly target: PlanaSidebarTarget;
  readonly project: ProjectCase;
  readonly menu: ReturnType<typeof useRowMenu>["menu"];
  readonly onDeleted: () => void;
}) {
  const { environmentId, app } = target;
  const gt = useGT();
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const canRestore = useCanRestore();
  const update = async (change: ProjectLifecycleChange) => {
    if (saving) return;
    const location = router.state.location;
    if (change.action === "delete") {
      const confirmed = await requestConfirmDialog(
        [
          gt`Delete project?`,
          project.title,
          gt`This project will be removed for everyone in your organization. Its chats, files and property links will be kept. You can restore it in Settings → Organization → Trash.`,
        ].join("\n\n"),
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    setSaving(true);
    const ok = await changeProject(appAtomRegistry, environmentId, app.id, project, change);
    setSaving(false);
    if (!ok) {
      toastManager.add({ type: "error", title: gt`Could not update project.` });
    } else if (change.action === "delete" && router.state.location === location) {
      onDeleted();
    }
  };
  if (project.deletedAt) {
    return project.supportsProjectDeletion ? (
      <Button
        size="xs"
        variant="outline"
        disabled={saving}
        onClick={() => void update({ action: "restore" })}
      >
        <T>Restore project</T>
      </Button>
    ) : null;
  }
  const open = project.state.category === "open";
  const next = nextProjectState(project);
  const canDelete = project.supportsProjectDeletion && canRestore;
  return (
    <>
      <RowMenu menu={menu} label={gt`Project actions`} disabled={saving}>
        <MenuItem onClick={() => setRenaming(true)}>
          <T>Rename</T>
        </MenuItem>
        {next && (
          <MenuItem onClick={() => void update({ action: "setState", state: next.name })}>
            {open ? <T>Close project</T> : <T>Reopen project</T>}
          </MenuItem>
        )}
        {canDelete && (
          <>
            <MenuSeparator />
            <MenuItem variant="destructive" onClick={() => void update({ action: "delete" })}>
              <T>Delete project</T>
            </MenuItem>
          </>
        )}
      </RowMenu>
      {renaming && (
        <ItemDialog
          kind="project"
          project={project}
          target={target}
          onClose={() => setRenaming(false)}
        />
      )}
    </>
  );
}

function ProjectView(props: {
  readonly desk: string;
  readonly target: PlanaSidebarTarget;
  readonly caseKey: string;
  readonly title: string;
  readonly project: ProjectCase | undefined;
  readonly onNavigate: () => void;
}) {
  const { target, project } = props;
  const row = useRowMenu();
  const { openScratchProject } = useScratchProject();
  const { environmentId, app } = target;
  const gt = useGT();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const listsLinkedThreads =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueLinkedThreads === true;
  const key = project === undefined ? null : caseIssueKey(app.id, project);
  const chat = projectChatTarget(environmentId, app, project, target.deskProjects);
  const linked = useEnvironmentQuery(
    key !== null && listsLinkedThreads
      ? issueEnvironment.linkedThreads({ environmentId, input: key })
      : null,
  ).data;
  const shells = useQuietThreadShells();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const chatActions = useChatActions(environmentId);
  const chats =
    key === null
      ? []
      : projectChats({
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
        });
  const { supportsUpdates } = usePropertyList(target);
  const properties = project?.properties ?? [];
  const linkProperty =
    project?.supportsPropertyLinks && !project.deletedAt && canOperate ? (
      <ProjectPropertyAction
        environmentId={environmentId}
        appId={app.id}
        project={project}
        compact={properties.length > 0}
      />
    ) : null;

  const startChat = async () => {
    if (!chat) return;
    await startProjectChat(chat, {
      router,
      handleNewThread,
      openScratchProject,
      onNavigate: props.onNavigate,
    });
  };

  const backToProjects = () => {
    appAtomRegistry.set(planaSidebarView(environmentId, app.id), ROOT_VIEW);
    if (canOperate && app.overviewTool) {
      props.onNavigate();
      void router.navigate({
        to: "/$environmentId/pages/$pageTool",
        params: { environmentId, pageTool: app.overviewTool },
        search: {},
      });
    }
  };

  const caseArgs = { desk: props.desk, key: props.caseKey };
  const prefetchCase = () =>
    prefetchAppPage(isReadOnlyPageTool(target.apps, app.showCaseTool), {
      environmentId,
      pageTool: app.showCaseTool,
      arguments: caseArgs,
    });
  const overviewReadOnly =
    app.overviewTool !== null && isReadOnlyPageTool(target.apps, app.overviewTool);
  const prefetchOverview = () => {
    if (!canOperate || !app.overviewTool) return;
    prefetchAppPage(overviewReadOnly, { environmentId, pageTool: app.overviewTool });
  };

  return (
    <>
      <SidebarGroup>
        <SidebarMenu>
          <ActionRow
            icon={<ArrowLeftIcon className="size-4" />}
            label={gt`All projects`}
            onClick={backToProjects}
            onPrefetch={prefetchOverview}
          />
        </SidebarMenu>
        <div className="flex flex-col items-start gap-1 px-2 pt-1.5 pb-2">
          <div
            className="group/menu-item flex w-full items-start justify-between gap-1"
            onContextMenu={row.onContextMenu}
          >
            {canOperate ? (
              <Link
                to="/$environmentId/pages/$pageTool"
                params={{ environmentId, pageTool: app.showCaseTool }}
                search={{ args: caseArgs }}
                preload="intent"
                className="wrap-anywhere min-w-0 pointer-coarse:py-2 rounded-sm font-semibold text-sm leading-tight outline-hidden ring-ring hover:underline focus-visible:ring-2 focus-visible:ring-inset"
                onClick={props.onNavigate}
                onFocus={prefetchCase}
                onPointerEnter={prefetchCase}
              >
                {project?.title ?? props.title}
              </Link>
            ) : (
              <span className="wrap-anywhere min-w-0 font-semibold text-sm leading-tight">
                {project?.title ?? props.title}
              </span>
            )}
            {project && canOperate && !project.deletedAt && (
              <ProjectActions
                menu={row.menu}
                project={project}
                target={target}
                onDeleted={backToProjects}
              />
            )}
          </div>
          {project && (
            <span className="text-muted-foreground text-xs">
              {gt`${plural(
                { count: properties.length },
                {
                  one: part`Project · ${{ count: properties.length }} property`,
                  other: part`Project · ${{ count: properties.length }} properties`,
                },
              )}`}
            </span>
          )}
          {project?.deletedAt ? (
            <div className="flex flex-wrap items-center gap-2">
              <Badge size="sm" variant="secondary">
                <T>Deleted</T>
              </Badge>
              {canOperate && (
                <ProjectActions
                  menu={row.menu}
                  project={project}
                  target={target}
                  onDeleted={backToProjects}
                />
              )}
            </div>
          ) : !project ? null : (
            <Badge size="sm" variant={project.state.category === "open" ? "info" : "secondary"}>
              {project.state.displayName ?? project.state.name}
            </Badge>
          )}
        </div>
      </SidebarGroup>
      <ProjectApps
        title={project?.title ?? props.title}
        target={target}
        desk={props.desk}
        caseKey={props.caseKey}
        onNavigate={props.onNavigate}
      />
      <SidebarSection section="project-chats" title={<T>Chats</T>}>
        <SidebarMenu>
          {chats.map((chat) => (
            <ChatRow
              key={chat.id}
              environmentId={environmentId}
              chat={chat}
              actions={chatActions}
              onNavigate={props.onNavigate}
            />
          ))}
          {!project?.deletedAt && (
            <>
              <ActionRow
                icon={<PlusIcon className="size-4" />}
                label={gt`New chat`}
                disabled={!canOperate || !chat}
                onClick={() => void startChat()}
              />
              {canOperate && key && target.deskProjects?.get(key.scope) === null ? (
                <EmptyRow>{gt`Link ${{ desk: key.scope }} to one workspace in Settings to start a chat.`}</EmptyRow>
              ) : null}
            </>
          )}
        </SidebarMenu>
      </SidebarSection>
      <SidebarSection
        section="project-properties"
        title={<T>Properties</T>}
        action={properties.length > 0 ? linkProperty : null}
      >
        {properties.length === 0 && linkProperty ? (
          <div className="px-2 py-1">{linkProperty}</div>
        ) : null}
        <SidebarMenu>
          {properties.map((property) => (
            <PropertyRow
              supportsUpdates={supportsUpdates}
              key={property.id}
              target={target}
              property={property}
              project={project}
              onNavigate={() => {
                if (project)
                  appAtomRegistry.set(
                    planaSidebarView(environmentId, app.id),
                    openProjectView(project),
                  );
                props.onNavigate();
              }}
            />
          ))}
          {project && properties.length === 0 && !linkProperty ? (
            <EmptyRow>
              <T>No linked properties.</T>
            </EmptyRow>
          ) : null}
        </SidebarMenu>
      </SidebarSection>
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
            const project = pending.find(
              ({ link }) =>
                link.threadRef.environmentId === session.environmentId &&
                link.threadRef.threadId === session.threadId &&
                link.projectId === session.projectId,
            )?.link;
            return project ? `${project.displayKey} ${project.title}` : gt`No project`;
          }}
        />
      </ul>
    </SidebarGroup>
  );
}

export function PlanaProjectSidebar(props: {
  readonly target: PlanaSidebarTarget | PendingCatalog;
  readonly onNavigate: () => void;
}): ReactNode {
  const { target, onNavigate } = props;
  if (target.app !== null) return <ProjectSidebar target={target} onNavigate={onNavigate} />;
  return (
    <>
      {target.loading ? (
        <div role="status" className="flex flex-col gap-2">
          <SidebarSection section="projects" title={<T>Projects</T>}>
            <LoadingRows />
          </SidebarSection>
          <SidebarSection section="properties" title={<T>Properties</T>}>
            <LoadingRows />
          </SidebarSection>
          <SidebarSection section="apps" title={<T>Apps</T>}>
            <LoadingRows />
          </SidebarSection>
        </div>
      ) : (
        <McpAppPagesSidebarGroup
          catalogOnly={target.catalogOnly === true}
          onNavigate={onNavigate}
        />
      )}
      <PlanaSharedChats />
      <LooseChats
        key={target.environmentId}
        environmentId={target.environmentId}
        appId={target.catalogOnly === false && !target.loading ? undefined : null}
        onNavigate={onNavigate}
      />
    </>
  );
}

function ProjectSidebar(props: {
  readonly target: PlanaSidebarTarget;
  readonly onNavigate: () => void;
}): ReactNode {
  const { target } = props;
  useAtomValue(caseLinks.watcher);
  const selected = useAtomValue(
    selectedProject({ environmentId: target.environmentId, app: target.app }),
  );
  useCacheSidebarValue(selected?.cacheKey, selected?.liveCase);
  return selected ? (
    <ProjectView
      key={JSON.stringify([target.environmentId, target.app.id, selected.desk, selected.caseKey])}
      desk={selected.desk}
      target={target}
      caseKey={selected.caseKey}
      title={selected.title}
      project={selected.project}
      onNavigate={props.onNavigate}
    />
  ) : (
    <RootView target={target} onNavigate={props.onNavigate} />
  );
}
