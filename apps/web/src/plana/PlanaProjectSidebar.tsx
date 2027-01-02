import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { usePlanaAuth } from "../auth/planaAuthClient";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  PLANA_SHARED_CHATS,
  PlanaSharedChat,
  parseExecutorDeskScope,
  threadIssueKeysEqual,
  type EnvironmentId,
  type InitialThreadIssue,
} from "@t3tools/contracts";
import { propertyReference } from "./propertyEnrichment";
import { SidebarCollection, useSidebarShortcuts, type SidebarEntry } from "./SidebarCollection";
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
  LayoutDashboardIcon,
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
import { useThreadActions } from "../hooks/useThreadActions";
import { ThreadRenameInput, useSidebarThreadRename } from "../components/sidebar/SidebarThreadRow";
import { SidebarSection } from "../components/sidebar/SidebarSection";
import { SidebarDraftBlock } from "../components/sidebar/SidebarDraftBlock";
import { useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import { Skeleton } from "../components/ui/skeleton";
import {
  AppPageButton,
  AppPagesSection,
  appPageLinkProps,
  prefetchAppPage,
  useAppPageLink,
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
import { useEnvironmentQuery } from "../state/query";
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
  useProjectChatActions,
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
  catalogKey,
  useCacheSidebarValue,
} from "./sidebarCache";

const NO_LINKED_THREADS: ReadonlyArray<never> = [];
const NO_PROJECT_VIEW = Atom.make(ROOT_VIEW);
const LOOSE_CHAT_LIMIT = 20;

type PlanaSidebarTarget = ComponentProps<typeof AppPagesSection>["catalog"] & {
  readonly app: PropertyApp;
};

export function usePlanaSidebar() {
  const catalog = useAtomValue(planaCatalog);
  useCacheSidebarValue(catalog ? catalogKey(catalog.environmentId) : undefined, catalog?.livePages);
  return catalog;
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
  const catalogAppId = catalog?.app?.id ?? null;
  const resolved = linkedCase(links, catalogAppId);
  const view = useAtomValue(
    catalog?.app && !resolved && links && links.length > 1
      ? planaSidebarView(catalog.environmentId, catalog.app.id)
      : NO_PROJECT_VIEW,
  );
  const selectedKey =
    view._tag === "project" && catalogAppId
      ? caseIssueKey(catalogAppId, { desk: view.desk, key: view.caseKey })
      : undefined;
  const selected = selectedKey && links?.find((link) => threadIssueKeysEqual(link, selectedKey));
  const project = resolved ?? selected ?? draft;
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
  const alreadySelected = selected !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the router owns the foreground chat; projectSidebarState.planaSidebarView keeps its case selected after a property chip leaves the chat route
  useLayoutEffect(() => {
    if (background || !environmentId || !appId || !canOperate || alreadySelected) return;
    appAtomRegistry.set(
      planaSidebarView(environmentId, appId),
      desk && key && title !== undefined ? openProjectView({ desk, key, title }) : ROOT_VIEW,
    );
  }, [background, environmentId, appId, canOperate, desk, key, title, alreadySelected]);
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
  if (!project)
    return {
      title: null,
      shortcuts:
        !background && catalog.app && catalog.livePages && canOperate
          ? { environmentId: catalog.environmentId, app: catalog.app, shown: catalog.shown }
          : undefined,
    };
  const fetched =
    scope && app?.id === scope.app
      ? decodeProjectCase(projects.data?.structuredContent, scope.desk, project.key)
      : undefined;
  const loading = app ? projects.isPending : catalog.loading;
  // Use the cached open-project list for presentation only; keep draft sending blocked until
  // the authoritative `page.cases.get` response confirms the project has not been deleted.
  const fallback =
    !background && !fetched && loading && scope && app?.id === scope.app
      ? decodeProjectCases(
          readCachedSidebarTool(
            sidebarCacheKey(catalog.environmentId, `${app.id}.page.cases.list`, OPEN_PROJECTS),
          ),
        ).find((item) => item.desk === scope.desk && item.key === project.key)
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

function RowWithMenu({
  label,
  menu,
  children,
}: {
  readonly label: string;
  readonly menu: ReactNode;
  readonly children: ReactNode;
}) {
  const [open, onOpenChange] = useState(false);
  return (
    <SidebarMenuItem
      className="flex items-center"
      onContextMenu={(event) => {
        // React bubbles events from portaled dialogs opened by the row.
        if (!menu || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        onOpenChange(true);
      }}
    >
      {children}
      {menu && (
        <div className="shrink-0 pointer-fine:opacity-0 group-hover/menu-item:opacity-100 group-focus-within/menu-item:opacity-100 has-[[data-popup-open]]:opacity-100">
          <Menu open={open} onOpenChange={onOpenChange}>
            <MenuTrigger render={<Button size="icon-xs" variant="ghost" />} aria-label={label}>
              <EllipsisIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">{menu}</MenuPopup>
          </Menu>
        </div>
      )}
    </SidebarMenuItem>
  );
}

type Chat = Pick<ReturnType<typeof looseChats>[number], "id" | "title">;

function useChatRow(environmentId: EnvironmentId) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { confirmAndDeleteThread } = useThreadActions();
  const rename = useSidebarThreadRename({ showErrorDetails: false });
  return (chat: Chat, onNavigate: () => void, star?: ReactNode) => {
    const ref = scopeThreadRef(environmentId, chat.id);
    if (rename.key === scopedThreadKey(ref) && rename.input) {
      return (
        <SidebarMenuItem key={chat.id} className="flex h-7 items-center">
          <ThreadRenameInput {...rename.input} />
        </SidebarMenuItem>
      );
    }
    const remove = async () => {
      const result = await confirmAndDeleteThread(ref, chat.title, { alwaysConfirm: true });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        toastManager.add({ type: "error", title: gt`Failed to delete thread` });
      }
    };
    return (
      <RowWithMenu
        key={chat.id}
        label={gt`Thread actions for ${{ title: chat.title }}`}
        menu={
          canOperate && (
            <>
              <MenuItem onClick={() => rename.start(ref, chat.title)}>{gt`Rename`}</MenuItem>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={() => void remove()}>{gt({
                context: "verb, delete the thread",
              })`Delete`}</MenuItem>
            </>
          )
        }
      >
        <SidebarMenuButton
          size="sm"
          render={
            <Link
              to="/$environmentId/$threadId"
              params={ref}
              preload="intent"
              activeOptions={{ exact: true, includeSearch: false }}
              activeProps={{ "data-active": true }}
              onClick={onNavigate}
            />
          }
        >
          <MessageSquareIcon className="size-4" />
          <span className="min-w-0 flex-1 truncate">{chat.title}</span>
        </SidebarMenuButton>
        {star}
      </RowWithMenu>
    );
  };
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
  const link = useAppPageLink(target.environmentId);
  const pages = target.shown.flatMap((app) =>
    app.pages.filter((page) => page.pageTool === app.projectTool),
  );
  if (pages.length === 0) return null;
  const project = { app: target.app.id, desk: props.desk, key: props.caseKey };
  return (
    <SidebarSection section="project-apps" title={<T>Apps</T>}>
      <SidebarMenu>
        {pages.map((page) => (
          <SidebarMenuItem key={page.pageTool}>
            <AppPageButton
              target={link(page.pageTool, props.onNavigate, { args: { project } }, page.readOnly)}
              icon={<AppWindowIcon className="size-4" />}
              label={formatAppPageTitle(page.title, page.pageTool)}
            />
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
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
            showMoreItems(appAtomRegistry, {
              environmentId: target.environmentId,
              input: { pageTool: target.app.showCaseTool, readOnlyName: name, arguments: args },
            }),
        }
      : null,
  };
}

function ProjectRow(props: {
  star?: ReactNode;
  readonly project: ProjectCase;
  readonly onOpen: (project: ProjectCase) => void;
}) {
  const { project } = props;
  const gt = useGT();
  const count = project.properties?.length ?? 0;
  return (
    <SidebarMenuItem className="flex items-center">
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
      {props.star}
    </SidebarMenuItem>
  );
}

function ClosedProjects({
  target,
  onOpen,
}: {
  target: PlanaSidebarTarget;
  onOpen: (project: ProjectCase) => void;
}) {
  const projects = useAppItems(
    target,
    target.app.id + ".page.cases.list",
    { ...OPEN_PROJECTS, state: "closed" },
    decodeProjectCases,
  );
  return projects.loading ? (
    <LoadingRows />
  ) : (
    <>
      {projects.items.map((project) => (
        <ProjectRow
          key={JSON.stringify([project.desk, project.key])}
          project={project}
          onOpen={onOpen}
        />
      ))}
      {projects.more && <ActionRow {...projects.more} />}
    </>
  );
}

function useOpenProject(
  { environmentId, app }: PlanaSidebarTarget,
  canOperate: boolean,
  onNavigate?: () => void,
) {
  const actions = useProjectChatActions();
  const { router } = actions;
  return async (project: ProjectCase) => {
    if (!canOperate) {
      appAtomRegistry.set(planaSidebarView(environmentId, app.id), openProjectView(project));
      return;
    }
    const isCurrent = beginProjectNavigation(router, environmentId, app.id);
    onNavigate?.();
    const chat = projectChatTarget(environmentId, app, project);
    if (chat) {
      const started = await startProjectChat(chat, { ...actions, isCurrent });
      if (!isCurrent()) return;
      if (started) {
        // Reusing the current draft can leave the route unchanged.
        appAtomRegistry.set(planaSidebarView(environmentId, app.id), openProjectView(project));
        return;
      }
    }
    await router.navigate({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId, pageTool: app.showCaseTool },
      search: { args: { desk: project.desk, key: project.key } },
    });
  };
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

function useLooseChats(props: {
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
  const route = useThreadRouteTarget();
  const chatRow = useChatRow(environmentId);
  const chatEntry = (chat: Chat): SidebarEntry => ({
    id: "chat:" + chat.id,
    target: { kind: "chat", id: chat.id, title: chat.title },
    title: chat.title,
    active:
      route?.kind === "server" &&
      route.threadRef.environmentId === environmentId &&
      route.threadRef.threadId === chat.id,
    render: (visit, star) =>
      chatRow(
        chat,
        () => {
          visit();
          props.onNavigate();
        },
        star,
      ),
  });
  const entries = chats.slice(0, chatLimit).map(chatEntry);
  return {
    chatEntry,
    section: "chats",
    title: gt`Chats`,
    entries,
    empty: (
      <EmptyRow>
        <T>No chats outside a project.</T>
      </EmptyRow>
    ),
    more:
      hasMore || shelf.loading || shelf.failed ? (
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
      ) : null,
  };
}
function LooseChats(props: Parameters<typeof useLooseChats>[0]) {
  const chats = useLooseChats(props);
  return <SidebarCollection {...chats} />;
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

function usePropertyRow(target: PlanaSidebarTarget) {
  const { environmentId, app } = target;
  const gt = useGT();
  const route = useThreadRouteTarget();
  const link = useAppPageLink(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const draft = useComposerDraftStore((state) => {
    if (!canOperate) return null;
    if (route?.kind === "server" && route.threadRef.environmentId === environmentId)
      return route.threadRef;
    if (
      route?.kind === "draft" &&
      state.getDraftSession(route.draftId)?.environmentId === environmentId
    )
      return route.draftId;
    return null;
  });
  const contexts = useComposerDraftStore(
    (state) => draft && state.getComposerDraft(draft)?.environmentContexts,
  );
  const attached = new Set(contexts?.map((record) => record.contextId));
  const readOnly = isReadOnlyPageTool(target.apps, app.showPropertyTool);
  return (property: PropertySelection, onNavigate: () => void, star?: ReactNode) => {
    const ref = propertyReference(target, property);
    return (
      <RowWithMenu
        key={property.id}
        label={gt`Property actions` + " · " + property.title}
        menu={
          draft && (
            <MenuItem
              disabled={attached.has(ref.contextId)}
              onClick={() => {
                useComposerDraftStore.getState().addEnvironmentContexts(draft, [ref]);
                onNavigate();
              }}
            >{gt`Add to chat`}</MenuItem>
          )
        }
      >
        <AppPageButton
          target={link(app.showPropertyTool, onNavigate, { args: ref.arguments }, readOnly)}
          icon={<Building2Icon className="size-4" />}
          label={property.title}
          detail={property.subtitle ?? undefined}
        />
        {star}
      </RowWithMenu>
    );
  };
}

function fileLinks(target: PlanaSidebarTarget) {
  return target.shown.flatMap((app) =>
    app.pages.filter(
      (page) =>
        page.sidebar &&
        (page.pageTool === target.app.filesTool || page.pageTool.endsWith(".artifacts.library")),
    ),
  );
}
export function PlanaFileLinks({
  target,
  onNavigate,
}: Pick<ProjectSidebarProps, "target" | "onNavigate">) {
  const { environmentId, app } = target;
  const view = useAtomValue(planaSidebarView(environmentId, app.id));
  const link = useAppPageLink(environmentId);
  const links = fileLinks(target);
  if (view._tag === "project" || !links.length) return null;
  return (
    <div className="shrink-0 border-sidebar-border border-t px-2 pt-1">
      <SidebarMenu>
        {links.map((page) => (
          <SidebarMenuItem key={page.pageTool}>
            <AppPageButton
              target={link(page.pageTool, onNavigate, {}, page.readOnly)}
              icon={<FolderIcon className="size-4" />}
              label={formatAppPageTitle(page.title, page.pageTool)}
            />
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </div>
  );
}

function SignedInRoot(props: ProjectSidebarProps) {
  const { userId, orgId } = usePlanaAuth();
  return <RootView {...props} account={[userId, orgId]} />;
}

function RootView(props: ProjectSidebarProps & { account?: readonly (string | null)[] }) {
  const { target } = props;
  const { environmentId, app } = target;
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openProject = useOpenProject(target, canOperate, props.onNavigate);
  const link = useAppPageLink(environmentId);
  const [expanded, setExpanded] = useState(false);
  const shortcuts = useSidebarShortcuts(JSON.stringify([props.account, environmentId, app.id]));
  const projects = useAppItems(
    target,
    app.id + ".page.cases.list",
    OPEN_PROJECTS,
    decodeProjectCases,
  );
  const properties = useAppItems(target, app.id + ".page.properties.list", {}, decodeProperties);
  const projectEntries = projects.items.map<SidebarEntry>((project) => ({
    id: JSON.stringify(["project", project.desk, project.key]),
    target: { kind: "project", desk: project.desk, key: project.key, title: project.title },
    title: project.title,
    render: (visit, star) => (
      <ProjectRow
        project={project}
        star={star}
        onOpen={() => {
          visit();
          void openProject(project);
        }}
      />
    ),
  }));
  const propertyRow = usePropertyRow(target);
  const propertyEntry = (property: PropertySelection): SidebarEntry => ({
    id: "property:" + property.id,
    target: { kind: "property", id: property.id, title: property.title },
    title: [property.title, property.subtitle].join(" "),
    render: (visit, star) =>
      propertyRow(
        property,
        () => {
          visit();
          props.onNavigate();
        },
        star,
      ),
  });
  const propertyEntries = properties.items.map(propertyEntry);
  const chats = useLooseChats({
    threads: props.threads,
    environmentId,
    appId: app.id,
    onNavigate: props.onNavigate,
  });
  const loaded = new Map(
    [...projectEntries, ...propertyEntries, ...chats.entries].map((entry) => [entry.id, entry]),
  );
  const favorites = shortcuts.favorites.flatMap<SidebarEntry>(({ id, target: saved }) => {
    const live = loaded.get(id);
    if (live) return [live];
    // Once a list is complete, a missing favorite is no longer available.
    if (saved.kind === "property") return properties.more ? [propertyEntry(saved)] : [];
    if (saved.kind === "chat") return chats.more ? [chats.chatEntry(saved)] : [];
    if (!projects.more) return [];
    // Only a live project may seed a draft. Ask the app to resolve older links.
    const args = { desk: saved.desk, key: saved.key };
    const readOnly = isReadOnlyPageTool(target.apps, app.showCaseTool);
    return [
      {
        id,
        target: saved,
        title: saved.title,
        render: (visit, star) => (
          <SidebarMenuItem className="flex items-center">
            <AppPageButton
              target={link(
                app.showCaseTool,
                () => {
                  visit();
                  props.onNavigate();
                },
                { args },
                readOnly,
              )}
              icon={<FolderIcon className="size-4" />}
              label={saved.title}
            />
            {star}
          </SidebarMenuItem>
        ),
      },
    ];
  });
  const links = fileLinks(target);
  const createRow = target.shown
    .find((entry) => entry.id === app.id)
    ?.rows.find((row) => row.pageTool === app.showPropertyTool && row.action === "create");
  const createAction = (action: "newProject" | "newProperty", label: string) => {
    const row = action === "newProperty" ? createRow : undefined;
    const tool = row?.pageTool ?? app.overviewTool;
    return canOperate && tool ? (
      <Button
        aria-label={label}
        title={label}
        size="icon-xs"
        variant="ghost"
        render={
          <Link
            {...appPageLinkProps(
              environmentId,
              tool,
              row ? { row: row.id } : { args: { action } },
              isReadOnlyPageTool(target.apps, tool),
              row?.arguments,
            )}
            onClick={props.onNavigate}
          />
        }
      >
        <PlusIcon className="size-3.5" />
      </Button>
    ) : null;
  };
  const overview = (tool: string | null | undefined, label: string) =>
    tool ? (
      <SidebarMenuItem>
        <AppPageButton
          target={link(tool, props.onNavigate, {}, isReadOnlyPageTool(target.apps, tool))}
          icon={<AppWindowIcon className="size-4" />}
          label={label}
        />
      </SidebarMenuItem>
    ) : null;
  return (
    <>
      {favorites.length > 0 && (
        <SidebarCollection
          section="favorites"
          shortcuts={shortcuts}
          entries={favorites}
          title={gt`Favorites`}
        />
      )}
      <SidebarCollection
        section="projects"
        shortcuts={shortcuts}
        entries={projectEntries}
        title={gt`Projects`}
        action={createAction("newProject", gt`New project`)}
        empty={
          projects.loading ? (
            <LoadingRows />
          ) : (
            <EmptyRow>
              <T>No open projects.</T>
            </EmptyRow>
          )
        }
        more={projects.more && <ActionRow {...projects.more} />}
        showAll={overview(app.overviewTool, gt`All projects`)}
        after={
          projects.hasClosed && (
            <>
              <ActionRow
                icon={
                  expanded ? (
                    <ChevronDownIcon className="size-4" />
                  ) : (
                    <ChevronRightIcon className="size-4" />
                  )
                }
                expanded={expanded}
                label={gt({ context: "projects that are closed" })`Closed`}
                onClick={() => setExpanded(!expanded)}
              />
              {expanded && <ClosedProjects target={target} onOpen={openProject} />}
            </>
          )
        }
      />
      <SidebarCollection
        section="properties"
        shortcuts={shortcuts}
        entries={propertyEntries}
        title={gt`Properties`}
        action={createAction("newProperty", gt`New property`)}
        empty={
          properties.loading ? (
            <LoadingRows />
          ) : (
            <EmptyRow>
              <T>No properties yet.</T>
            </EmptyRow>
          )
        }
        more={properties.more && <ActionRow {...properties.more} />}
        showAll={overview(app.propertyOverviewTool, gt`All properties`)}
      />
      <AppPagesSection
        catalog={target}
        onNavigate={props.onNavigate}
        filterApp={(entry) =>
          entry.id !== app.id
            ? { ...entry, pages: entry.pages.filter((page) => !links.includes(page)) }
            : {
                ...entry,
                rows: entry.rows.filter(
                  (row) =>
                    (row.action === "create" && row !== createRow) ||
                    (row.pageTool !== app.showCaseTool && row.pageTool !== app.showPropertyTool),
                ),
                pages: entry.pages.filter(
                  (page) =>
                    !links.includes(page) &&
                    page.pageTool !== app.overviewTool &&
                    page.pageTool !== app.propertyOverviewTool,
                ),
              }
        }
      >
        {canOperate && !links.some((page) => page.pageTool === app.filesTool) && (
          <FolderImport environmentId={environmentId} app={app.id} />
        )}
      </AppPagesSection>
      <PlanaSharedChats />
      <SidebarCollection {...chats} shortcuts={shortcuts} />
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
  const { environmentId, app } = target;
  const gt = useGT();
  const actions = useProjectChatActions();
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
  const propertyRow = usePropertyRow(target);
  const chatRow = useChatRow(environmentId);
  const backToProjects = () => {
    appAtomRegistry.set(planaSidebarView(environmentId, app.id), ROOT_VIEW);
    if (canOperate && app.overviewTool) {
      props.onNavigate();
      void actions.router.navigate({
        to: "/$environmentId/pages/$pageTool",
        params: { environmentId, pageTool: app.overviewTool },
        search: {},
      });
    }
  };

  const pageLink = useAppPageLink(environmentId);
  const caseSearch = { args: { desk: props.desk, key: props.caseKey } };
  const caseReadOnly = isReadOnlyPageTool(target.apps, app.showCaseTool);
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
              {...appPageLinkProps(environmentId, app.showCaseTool, caseSearch, caseReadOnly)}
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
        <SidebarMenu>
          <SidebarMenuItem>
            <AppPageButton
              target={pageLink(app.showCaseTool, props.onNavigate, caseSearch, caseReadOnly)}
              icon={<LayoutDashboardIcon className="size-4" />}
              label={gt`Overview`}
            />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
      <ProjectApps
        target={target}
        desk={props.desk}
        caseKey={props.caseKey}
        onNavigate={props.onNavigate}
      />
      <SidebarSection section="project-chats" title={<T>Chats</T>}>
        <SidebarMenu>
          {!project?.deletedAt && (
            <ActionRow
              icon={<PlusIcon className="size-4" />}
              label={gt`New chat`}
              disabled={!canOperate || !chat}
              onClick={() => {
                if (chat) void startProjectChat(chat, { ...actions, onNavigate: props.onNavigate });
              }}
            />
          )}
          {chats.map((chat) => chatRow(chat, props.onNavigate))}
        </SidebarMenu>
      </SidebarSection>
      <SidebarSection section="project-properties" title={<T>Properties</T>}>
        <SidebarMenu>
          {properties.map((property) => propertyRow(property, props.onNavigate))}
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
  readonly target: NonNullable<ReturnType<typeof usePlanaSidebar>>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly onNavigate: () => void;
}): ReactNode {
  const { target, onNavigate } = props;
  if (target.app) return <ProjectSidebar {...props} target={{ ...target, app: target.app }} />;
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
      ) : target.livePages ? (
        <AppPagesSection catalog={target} onNavigate={onNavigate} />
      ) : (
        <McpAppPagesSidebarGroup catalogOnly onNavigate={onNavigate} />
      )}
      <PlanaSharedChats />
      <LooseChats
        threads={props.threads}
        key={target.environmentId}
        environmentId={target.environmentId}
        appId={target.livePages ? undefined : null}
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
  ) : isPlanaAuthConfigured() ? (
    <SignedInRoot {...props} />
  ) : (
    <RootView {...props} />
  );
}
