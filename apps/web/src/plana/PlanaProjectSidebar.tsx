import * as Schema from "effect/Schema";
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
  threadIssueKeysEqual,
  type EnvironmentId,
  type InitialThreadIssue,
  type McpAppPagesApp,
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
import {
  use,
  useEffect,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";

import { BackgroundThreadContext } from "../components/chat/backgroundThread";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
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
import { useRenameThread, useThreadActions } from "../hooks/useThreadActions";
import { ThreadRenameInput } from "../components/sidebar/SidebarThreadRow";
import { SidebarSection } from "../components/sidebar/SidebarSection";
import { SidebarDraftBlock } from "../components/sidebar/SidebarDraftBlock";
import { useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { type NewThreadHandler, useNewThreadHandler } from "../hooks/useHandleNewThread";
import { Skeleton } from "../components/ui/skeleton";
import {
  AppPagesMenu,
  appPageLinkProps,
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
  useServerConfigs,
} from "../state/entities";
import { issueEnvironment } from "../state/issues";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useEnvironmentQuery, useEnvironmentQueryData } from "../state/query";
import { mcpAppPages } from "../mcpAppPages/state";
import { useEnvironmentScope } from "../state/session";
import { FolderImport } from "./FolderImport";
import {
  OPEN_PROJECTS,
  planaNewChat,
  projectChatTarget,
  selectedProject,
  beginProjectNavigation,
  startPlanaChat,
  startProjectChat,
} from "./projectChat";
import {
  isExecutorAppLink,
  linkedCase,
  caseIssueKey,
  decodeListPage,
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
  showMoreItems,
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
  readonly shown: ReadonlyArray<McpAppPagesApp>;
  readonly rowApps?: ReadonlyArray<string> | undefined;
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly hidden: ReadonlyArray<string>;
  readonly server: string;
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
  if (!catalog?.app) return catalog;
  const { environmentId, pages, hidden, shown, app } = catalog;
  return {
    environmentId,
    app,
    shown,
    rowApps: catalog.livePages?.rowApps?.filter((id) => shown.some((app) => app.id === id)),
    apps: pages.apps,
    hidden,
    server: pages.server,
  };
}

export function usePlanaNewChat(handleNewThread: NewThreadHandler, onNavigate: () => void) {
  const target = useAtomValue(planaNewChat);
  const scratch = useScratchProject();
  const router = useRouter();
  return {
    disabled: target === null,
    start: () => {
      if (target) void startPlanaChat(target, { ...scratch, router, handleNewThread, onNavigate });
    },
  };
}

export function usePlanaChat(
  thread: EnvironmentThreadShell | undefined,
  draft?: InitialThreadIssue,
) {
  const gt = useGT();
  const target = useAtomValue(planaCatalog);
  const appId = target?.app?.id ?? null;
  const links = thread?.issues?.filter((link) => isExecutorAppLink(link, null));
  const catalog = useAtomValue(
    thread && (links?.length || draft) && thread.environmentId !== target?.environmentId
      ? planaCatalogFor(thread.environmentId)
      : planaCatalog,
  );
  const project = linkedCase(links, catalog?.app?.id ?? null) ?? draft;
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the router owns the foreground chat; projectSidebarState.planaSidebarView keeps its case selected after a property chip leaves the chat route
  useLayoutEffect(() => {
    if (background || !environmentId || !appId || !canOperate) return;
    appAtomRegistry.set(
      planaSidebarView(environmentId, appId),
      desk && key && title !== undefined ? openProjectView({ desk, key, title }) : ROOT_VIEW,
    );
  }, [background, environmentId, appId, canOperate, desk, key, title]);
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
  // the authoritative `page.cases.get` response confirms the project has not been deleted.
  const fallback =
    !background && !fetched && loading && app
      ? decodeProjectCases(
          readCachedSidebarTool(
            sidebarCacheKey(catalog.environmentId, `${app.id}.page.cases.list`, OPEN_PROJECTS),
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
  children,
}: {
  readonly menu: ReturnType<typeof useRowMenu>["menu"];
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="shrink-0 pointer-fine:opacity-0 group-hover/menu-item:opacity-100 group-focus-within/menu-item:opacity-100 has-[[data-popup-open]]:opacity-100">
      <Menu open={menu.open} onOpenChange={menu.onOpenChange}>
        <MenuTrigger render={<Button size="icon-xs" variant="ghost" />} aria-label={label}>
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
    props.readOnly,
  );
  return (
    <SidebarMenuItem
      onContextMenu={props.onContextMenu}
      className={props.action ? "flex items-center" : undefined}
    >
      <SidebarMenuButton size="sm" {...target}>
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

function ChatRows({
  environmentId,
  chats,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly chats: ReadonlyArray<Chat>;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { confirmAndDeleteThread } = useThreadActions();
  const rename = useRenameThread({ showErrorDetails: false });
  const actions = canOperate
    ? {
        rename,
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
      }
    : null;
  return chats.map((chat) => (
    <ChatRow
      key={chat.id}
      environmentId={environmentId}
      chat={chat}
      actions={actions}
      onNavigate={onNavigate}
    />
  ));
}

function ChatRow(props: {
  readonly environmentId: EnvironmentId;
  readonly chat: Chat;
  readonly actions: {
    rename: ReturnType<typeof useRenameThread>;
    remove: (chat: Chat) => Promise<void>;
  } | null;
  readonly onNavigate: () => void;
}) {
  const { chat, actions } = props;
  const row = useRowMenu();
  const gt = useGT();
  const [editing, setEditing] = useState<{ original: string; title: string } | null>(null);
  if (editing !== null && actions) {
    return (
      <SidebarMenuItem className="flex h-7 items-center">
        <ThreadRenameInput
          title={editing.title}
          onTitleChange={(title) => setEditing({ ...editing, title })}
          onCancel={() => setEditing(null)}
          onCommit={() => {
            setEditing(null);
            void actions.rename(
              scopeThreadRef(props.environmentId, chat.id),
              editing.original,
              editing.title,
            );
          }}
        />
      </SidebarMenuItem>
    );
  }
  return (
    <SidebarMenuItem className="flex items-center" onContextMenu={row.onContextMenu}>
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
          <MenuItem
            onClick={() => setEditing({ original: chat.title, title: chat.title })}
          >{gt`Rename`}</MenuItem>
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

function ProjectApps(props: {
  readonly target: PlanaSidebarTarget;
  readonly desk: string;
  readonly caseKey: string;
  readonly onNavigate: () => void;
}) {
  const { target } = props;
  const pages = target.shown.flatMap((app) =>
    app.pages.filter((page) => page.pageTool === app.projectTool),
  );
  if (pages.length === 0) return null;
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
      </SidebarMenu>
    </SidebarSection>
  );
}

function AppsSection(props: {
  readonly target: PlanaSidebarTarget;
  readonly onNavigate: () => void;
}) {
  const { environmentId } = props.target;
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
      <AppRows {...props} />
    </SidebarSection>
  );
}

function AppRows({ target, onNavigate }: Pick<ProjectSidebarProps, "target" | "onNavigate">) {
  const { environmentId, rowApps, app } = target;
  const canOpenPages = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const detail = useEnvironmentQueryData(
    rowApps?.length ? mcpAppPages.pages({ environmentId, input: { rowApps } }) : null,
  );
  const apps = target.shown.map((entry) => {
    const rows =
      rowApps?.includes(entry.id) && detail?._tag === "ready" && detail.server === target.server
        ? (detail.apps.find((other) => other.id === entry.id)?.rows ?? [])
        : entry.rows;
    if (entry.id !== app.id) return { ...entry, rows };
    return {
      ...entry,
      rows: rows.filter(
        (row) =>
          row.action === "create" ||
          (row.pageTool !== app.showCaseTool && row.pageTool !== app.showPropertyTool),
      ),
      pages: entry.pages.filter((page) => page.pageTool !== app.overviewTool),
    };
  });
  return (
    <AppPagesMenu environmentId={environmentId} apps={apps} onNavigate={onNavigate} layout="flat">
      {canOpenPages && <FolderImport environmentId={environmentId} app={app.id} />}
    </AppPagesMenu>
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
  const cacheKey =
    args.state === "closed" ? undefined : sidebarCacheKey(target.environmentId, name, args);
  useCacheSidebarValue(cacheKey, livePage);
  const page = livePage ?? (loading && cacheKey ? readCachedSidebarTool(cacheKey) : null);
  const listPage = decodeListPage(page);
  const more = !!listPage?.nextCursor;
  return {
    items: decode(page),
    hasClosed: listPage?.hasClosed === true,
    loading: loading && page === null,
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

function ProjectRows({
  target,
  onOpen,
  closed = false,
}: {
  readonly target: PlanaSidebarTarget;
  readonly onOpen: (project: ProjectCase) => void;
  readonly closed?: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const projects = useAppItems(
    target,
    `${target.app.id}.page.cases.list`,
    closed ? { ...OPEN_PROJECTS, state: "closed" } : OPEN_PROJECTS,
    decodeProjectCases,
  );
  if (projects.loading) return <LoadingRows />;
  return (
    <>
      {projects.items.map((project) => (
        <ProjectRow
          key={JSON.stringify([project.desk, project.key])}
          project={project}
          onOpen={onOpen}
        />
      ))}
      {projects.more && <ActionRow {...projects.more} />}
      {!closed && !projects.items.length && (
        <EmptyRow>
          <T>No open projects.</T>
        </EmptyRow>
      )}
      {!closed && projects.hasClosed && (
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
          {expanded && <ProjectRows target={target} onOpen={onOpen} closed />}
        </>
      )}
    </>
  );
}

function useOpenProject(
  { environmentId, app }: PlanaSidebarTarget,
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
    const chat = projectChatTarget(environmentId, app, project);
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
  target,
  property,
  onNavigate,
}: {
  target: PlanaSidebarTarget;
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
  return (
    <PageRow
      environmentId={environmentId}
      pageTool={app.showPropertyTool}
      args={ref.arguments}
      readOnly={isReadOnlyPageTool(target.apps, app.showPropertyTool)}
      icon={<Building2Icon className="size-4" />}
      label={property.title}
      detail={property.subtitle ?? undefined}
      onClick={onNavigate}
      onContextMenu={row.onContextMenu}
      action={
        canOperate &&
        draft !== null && (
          <RowMenu menu={row.menu} label={gt`Property actions` + " · " + property.title}>
            <MenuItem
              disabled={!!attached}
              onClick={() => {
                useComposerDraftStore.getState().addEnvironmentContexts(draft, [ref]);
                onNavigate();
              }}
            >{gt`Add to chat`}</MenuItem>
          </RowMenu>
        )
      }
    />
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
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId;
  readonly appId: string | null | undefined;
  readonly onNavigate: () => void;
}) {
  const { environmentId, appId } = props;
  const gt = useGT();
  const [requested, setRequested] = useState<number | null>(null);
  const chatLimit = requested ?? LOOSE_CHAT_LIMIT;
  const chats = looseChats(props.threads, appId);
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId, projectIds: null }],
    expanded: requested !== null,
    visibleCount: chatLimit,
  });
  useOlderSettledShelfGrowth(shelf, chats);
  const hasMore =
    chats.length > chatLimit ||
    (shelf.environments.get(environmentId)?.pages.frontier != null &&
      shelf.unloadedCount(props.threads) > 0);
  return (
    <SidebarSection section="chats" title={<T>Chats</T>}>
      <SidebarMenu>
        <ChatRows
          environmentId={environmentId}
          chats={chats.slice(0, chatLimit)}
          onNavigate={props.onNavigate}
        />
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

function PropertyRows({ target, onNavigate }: Pick<ProjectSidebarProps, "target" | "onNavigate">) {
  const properties = useAppItems(
    target,
    `${target.app.id}.page.properties.list`,
    {},
    decodeProperties,
  );
  return (
    <>
      {properties.loading && properties.items.length === 0 ? <LoadingRows /> : null}
      <SidebarMenu>
        {properties.items.map((property) => (
          <PropertyRow
            key={property.id}
            target={target}
            property={property}
            onNavigate={onNavigate}
          />
        ))}
        {properties.more && <ActionRow {...properties.more} />}
        {properties.items.length === 0 && !properties.loading ? (
          <EmptyRow>
            <T>No properties yet.</T>
          </EmptyRow>
        ) : null}
      </SidebarMenu>
    </>
  );
}

function RootView(props: ProjectSidebarProps) {
  const { target } = props;
  const { environmentId, app } = target;
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openProject = useOpenProject(target, canOperate, props.onNavigate);
  const createAction = (action: "newProject" | "newProperty", label: string) =>
    canOperate && app.overviewTool ? (
      <Button
        aria-label={label}
        title={label}
        size="icon-xs"
        variant="ghost"
        render={
          <Link
            {...appPageLinkProps(
              environmentId,
              app.overviewTool,
              { args: { action } },
              isReadOnlyPageTool(target.apps, app.overviewTool),
            )}
            onClick={props.onNavigate}
          />
        }
      >
        <PlusIcon className="size-3.5" />
      </Button>
    ) : null;
  return (
    <>
      <SidebarSection
        section="projects"
        title={<T>Projects</T>}
        action={createAction("newProject", gt`New project`)}
      >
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
          <ProjectRows target={target} onOpen={openProject} />
        </SidebarMenu>
      </SidebarSection>
      <SidebarSection
        section="properties"
        title={<T>Properties</T>}
        action={createAction("newProperty", gt`New property`)}
      >
        <PropertyRows target={target} onNavigate={props.onNavigate} />
      </SidebarSection>
      <AppsSection target={target} onNavigate={props.onNavigate} />
      <PlanaSharedChats />
      <LooseChats
        threads={props.threads}
        key={environmentId}
        environmentId={environmentId}
        appId={app.id}
        onNavigate={props.onNavigate}
      />
    </>
  );
}

function ProjectView(
  props: ProjectSidebarProps & {
    readonly desk: string;
    readonly caseKey: string;
    readonly title: string;
    readonly project: ProjectCase | undefined;
  },
) {
  const { target, project } = props;
  const { openScratchProject } = useScratchProject();
  const { environmentId, app } = target;
  const gt = useGT();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const listsLinkedThreads =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueLinkedThreads === true;
  const key = project === undefined ? null : caseIssueKey(app.id, project);
  const chat = projectChatTarget(environmentId, app, project);
  const linked = useEnvironmentQuery(
    key !== null && listsLinkedThreads
      ? issueEnvironment.linkedThreads({ environmentId, input: key })
      : null,
  ).data;
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const chats =
    key === null
      ? []
      : projectChats({
          shells: props.threads,
          loadedThreadRefs,
          key,
          linked: visibleLinkedThreads(
            linked?.threads ?? NO_LINKED_THREADS,
            environmentId,
            loadedThreadRefs,
            hiddenKeys,
            hidingAnywhere,
          ),
        });
  const properties = project?.properties ?? [];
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
          {canOperate ? (
            <Link
              {...appPageLinkProps(
                environmentId,
                app.showCaseTool,
                { args: { desk: props.desk, key: props.caseKey } },
                isReadOnlyPageTool(target.apps, app.showCaseTool),
              )}
              className="wrap-anywhere min-w-0 pointer-coarse:py-2 rounded-sm font-semibold text-sm leading-tight outline-hidden ring-ring hover:underline focus-visible:ring-2 focus-visible:ring-inset"
              onClick={props.onNavigate}
            >
              {project?.title ?? props.title}
            </Link>
          ) : (
            <span className="wrap-anywhere min-w-0 font-semibold text-sm leading-tight">
              {project?.title ?? props.title}
            </span>
          )}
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
            <Badge size="sm" variant="secondary">
              <T>Deleted</T>
            </Badge>
          ) : !project ? null : (
            <Badge size="sm" variant={project.state.category === "open" ? "info" : "secondary"}>
              {project.state.displayName ?? project.state.name}
            </Badge>
          )}
        </div>
      </SidebarGroup>
      <ProjectApps
        target={target}
        desk={props.desk}
        caseKey={props.caseKey}
        onNavigate={props.onNavigate}
      />
      <SidebarSection section="project-chats" title={<T>Chats</T>}>
        <SidebarMenu>
          <ChatRows environmentId={environmentId} chats={chats} onNavigate={props.onNavigate} />
          {!project?.deletedAt && (
            <ActionRow
              icon={<PlusIcon className="size-4" />}
              label={gt`New chat`}
              disabled={!canOperate || !chat}
              onClick={() => void startChat()}
            />
          )}
        </SidebarMenu>
      </SidebarSection>
      <SidebarSection section="project-properties" title={<T>Properties</T>}>
        <SidebarMenu>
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
                props.onNavigate();
              }}
            />
          ))}
          {project && properties.length === 0 ? (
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
  const gt = useGT();
  return (
    <SidebarGroup>
      <ul>
        <SidebarDraftBlock
          {...props}
          draftLabel={({ initialIssue }) =>
            initialIssue ? `${initialIssue.displayKey} ${initialIssue.title}` : gt`No project`
          }
        />
      </ul>
    </SidebarGroup>
  );
}

export function PlanaProjectSidebar(props: {
  readonly target: PlanaSidebarTarget | PendingCatalog;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly onNavigate: () => void;
}): ReactNode {
  const { target, onNavigate } = props;
  if (target.app !== null) return <ProjectSidebar {...props} target={target} />;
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
        threads={props.threads}
        key={target.environmentId}
        environmentId={target.environmentId}
        appId={target.catalogOnly === false && !target.loading ? undefined : null}
        onNavigate={onNavigate}
      />
    </>
  );
}

type ProjectSidebarProps = {
  readonly target: PlanaSidebarTarget;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly onNavigate: () => void;
};

function ProjectSidebar(props: ProjectSidebarProps): ReactNode {
  const { target } = props;
  const selected = useAtomValue(
    selectedProject({ environmentId: target.environmentId, app: target.app }),
  );
  const { environmentId, app } = target;
  const live = selected?.project;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep persisted composer draft labels in sync with Executor renames.
  useEffect(() => {
    if (!live) return;
    const key = caseIssueKey(app.id, live);
    useComposerDraftStore.setState((state) => {
      const current = state.draftThreadsByThreadKey;
      let drafts = current;
      for (const [id, draft] of Object.entries(current)) {
        const issue = draft.initialIssue;
        if (
          draft.environmentId !== environmentId ||
          !issue ||
          issue.title === live.title ||
          !threadIssueKeysEqual(issue, key)
        )
          continue;
        if (drafts === current) drafts = { ...current };
        drafts[id] = { ...draft, initialIssue: { ...issue, title: live.title } };
      }
      return drafts === current ? state : { draftThreadsByThreadKey: drafts };
    });
  }, [live, app.id, environmentId]);
  return selected ? (
    <ProjectView
      key={JSON.stringify([target.environmentId, target.app.id, selected.desk, selected.caseKey])}
      {...props}
      desk={selected.desk}
      caseKey={selected.caseKey}
      title={selected.title}
      project={selected.project}
    />
  ) : (
    <RootView {...props} />
  );
}
