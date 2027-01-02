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
  parseExecutorDeskScope,
  threadIssueKeysEqual,
  type EnvironmentId,
  type McpAppPagesApp,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { deepEqual, Link, useRouter } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import {
  AppWindowIcon,
  ArrowLeftIcon,
  Building2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FileTextIcon,
  FolderIcon,
  LayoutDashboardIcon,
  MessageSquareIcon,
  PlusIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  use,
  useEffect,
  useId,
  useRef,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { watchAssessment, isWatchingAssessment } from "./municipalAssessment";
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
import { Textarea } from "../components/ui/textarea";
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
import { awaitAtomResult, isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useThreadActions } from "../hooks/useThreadActions";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ThreadRenameInput } from "../components/sidebar/SidebarThreadRow";
import { SidebarCollection, useSidebarShortcuts, type SidebarEntry } from "./SidebarCollection";
import { SidebarSection } from "../components/sidebar/SidebarSection";
import { SidebarDraftBlock } from "../components/sidebar/SidebarDraftBlock";
import { useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { usePrimaryUiSurfaces } from "../uiSurfaces";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useRightPanelStore } from "../rightPanelStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { Skeleton } from "../components/ui/skeleton";
import {
  AppPagesMenu,
  prefetchAppPage,
  useAppPageLink,
  useActiveAppPageArgs,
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
import { randomUUID } from "../lib/utils";
import { useManagedPolicy } from "../state/managedPolicy";
import { serverEnvironment } from "../state/server";
import { municipalApp, permitDesk } from "@t3tools/shared/planaAssessment";
import { SANDBOX_FILES_ROOT } from "@t3tools/shared/sandboxOutputs";
import { MunicipalCaseDialog, useLaunchAssessment } from "./MunicipalCaseDialog";
import { isManagedExecutor } from "./pageConfirmation";
import { resolvePolicyApiUrl } from "./policyApiUrl";
import { FolderImport } from "./FolderImport";
import { propertyReference } from "./propertyEnrichment";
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
  caseDisplayKey,
  caseIssueKey,
  caseDocuments,
  caseFiles,
  caseFileName,
  type ProjectFileTarget,
  casePageArgs,
  decodeProjectCase,
  decodeProjectCases,
  decodeProperties,
  findPropertyApp,
  sidebarAppEntries,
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
  createProperty,
  saveProperty,
  changeProject,
  type ProjectLifecycleChange,
  caseLinks,
  planaCatalog,
  planaCatalogFor,
  planaSidebarView,
  projectCaseRead,
  municipalAssessments,
  savedAssessments,
} from "./projectSidebarState";
import {
  readCachedSidebarTool,
  sidebarCacheKey,
  useCacheSidebarCatalog,
  useCacheSidebarValue,
} from "./sidebarCache";

const NO_LINKED_THREADS: ReadonlyArray<never> = [];
const NO_PROJECT_VIEW = Atom.make(ROOT_VIEW);
const LOOSE_CHAT_LIMIT = 20;

interface PlanaSidebarTarget {
  readonly environmentId: EnvironmentId;
  readonly app: PropertyApp;
  readonly createPropertyRow?: string | undefined;
  readonly loadingPropertyRow?: boolean | undefined;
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
    createPropertyRow: shown
      .find((entry) => entry.id === app.id)
      ?.rows.find((row) => row.action === "create" && row.pageTool === app.showPropertyTool)?.id,
    loadingPropertyRow: catalog.loadingPropertyRow,
    sidebarApps: shown.map((entry) => sidebarAppEntries(entry, app)),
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
  const project = resolved ?? selected ?? (draft && { ...draft, ...draft.key });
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
  const threadId = thread?.id;
  const saveError = gt`Could not save the assessment. Reopen the chat to retry.`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resume an interrupted Executor save after a reload or revisiting an older assessment
  useEffect(() => {
    if (
      !canOperate ||
      !environmentId ||
      !threadId ||
      appId !== municipalApp ||
      desk !== permitDesk ||
      !key ||
      draft
    )
      return;
    watchAssessment(scopeThreadRef(environmentId, threadId), key, () => {
      toastManager.add({
        type: "error",
        title: saveError,
      });
    });
  }, [canOperate, environmentId, threadId, appId, desk, key, draft, saveError]);
  const title = project?.title;
  const starting = useAtomValue(startingProjectChat) > 0;
  const alreadySelected = selected !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- projectSidebarState retains the foreground chat's selection when a property chip leaves the chat route
  useLayoutEffect(() => {
    if (background || !environmentId || !appId || !canOperate) return;
    if (starting || alreadySelected) return;
    appAtomRegistry.set(
      planaSidebarView(environmentId, appId),
      desk && key && title !== undefined ? openProjectView({ desk, key, title }) : ROOT_VIEW,
    );
  }, [background, environmentId, appId, canOperate, desk, key, title, starting, alreadySelected]);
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
  if (!project) {
    return {
      title: null,
      shortcuts:
        canOperate && catalog.app && !links?.length
          ? { environmentId: catalog.environmentId, app: catalog.app, shown: catalog.shown }
          : null,
    };
  }
  const matchesProject = (item: ProjectCase) =>
    app != null && threadIssueKeysEqual(project, caseIssueKey(app.id, item));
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
  readonly star?: ReactNode;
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
      {props.star}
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
  if (!localDocumentsEnabled || !canOpen || documentApp(target.apps, target.app.id)) return null;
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

function fileLinks(target: PlanaSidebarTarget) {
  const pages = target.sidebarApps.flatMap((app) => app.pages.filter((page) => page.sidebar));
  const files = pages.find((page) => page.pageTool === target.app.filesTool);
  const documents = pages.filter((page) => page.pageTool.endsWith(".artifacts.library"));
  return files ? [files, ...documents] : documents;
}

export function PlanaFileLinks({ target, onNavigate }: RootProps) {
  const { environmentId, app } = target;
  const selected = useAtomValue(selectedProject({ environmentId, app }));
  const canOpen = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (selected) return null;
  const documents = browserDocuments(target, canOpen, onNavigate);
  const links = fileLinks(target).filter((page) => page.pageTool !== documents?.pageTool);
  if (!links.length && !documents) return null;
  return (
    <div className="shrink-0 border-sidebar-border border-t px-2 pt-1">
      <SidebarMenu>
        {links.map((page) => (
          <PageRow
            key={page.pageTool}
            environmentId={environmentId}
            pageTool={page.pageTool}
            readOnly={page.readOnly === true}
            icon={page.pageTool === app.filesTool ? <FolderIcon /> : <FileTextIcon />}
            label={formatAppPageTitle(page.title, page.pageTool)}
            onClick={onNavigate}
          />
        ))}
        {documents?.item}
      </SidebarMenu>
    </div>
  );
}

function AppsSection(props: {
  readonly target: PlanaSidebarTarget;
  readonly onNavigate: () => void;
}) {
  const { environmentId } = props.target;
  const canOpenPages = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const links = fileLinks(props.target);
  const apps = props.target.sidebarApps.map((app) => ({
    ...app,
    pages: app.pages.filter((page) => !links.includes(page)),
  }));
  const showUpload =
    canOpenPages &&
    !!props.target.app.showPropertyTool &&
    !links.some((page) => page.pageTool === props.target.app.filesTool);
  if (
    !showUpload &&
    !apps.some((app) => app.rows.length || app.pages.some((page) => page.sidebar)) &&
    !props.target.apps.some((app) => props.target.hidden.includes(app.id))
  )
    return null;
  return (
    <SidebarSection section="apps" title={<T>Apps</T>}>
      <ManageAppsButton
        restoreOnly
        environmentId={environmentId}
        server={props.target.server}
        apps={props.target.apps}
        hidden={props.target.hidden}
      />
      <AppPagesMenu
        environmentId={environmentId}
        apps={apps}
        onNavigate={props.onNavigate}
        layout="flat"
      >
        {showUpload && <FolderImport environmentId={environmentId} app={props.target.app.id} />}
      </AppPagesMenu>
    </SidebarSection>
  );
}

const noItems = Atom.make(AsyncResult.success({ items: [] }));
function useAppItems<A>(
  target: PlanaSidebarTarget,
  name: string,
  args: Readonly<Record<string, unknown>>,
  decode: (structured: unknown) => ReadonlyArray<A>,
  enabled = true,
) {
  const gt = useGT();
  const result = useAtomValue(
    enabled ? appTool(target.environmentId, target.app.showCaseTool, name, args) : noItems,
  );
  const livePage = AsyncResult.getOrElse(result, () => null);
  const loading = AsyncResult.isInitial(result) || result.waiting;
  const cacheKey = sidebarCacheKey(target.environmentId, name, args);
  useCacheSidebarValue(enabled ? cacheKey : undefined, livePage);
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
  readonly star?: ReactNode;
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
        {project.properties && (
          <span className="sr-only">
            {gt`${plural(
              { count },
              {
                one: part`${{ count }} property`,
                other: part`${{ count }} properties`,
              },
            )}`}
          </span>
        )}
      </SidebarMenuButton>
      {props.star}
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

function useVisibleCaseChats(environmentId: EnvironmentId) {
  const shells = useQuietThreadShells();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  return (
    key: ReturnType<typeof caseIssueKey>,
    linked: Parameters<typeof projectChats>[0]["linked"] = NO_LINKED_THREADS,
  ) =>
    projectChats({
      shells,
      environmentId,
      key,
      linked: visibleLinkedThreads(
        linked,
        environmentId,
        loadedThreadRefs,
        hiddenKeys,
        hidingAnywhere,
      ),
    });
}

export function useOpenProject(
  {
    environmentId,
    app,
    deskProjects,
  }: Pick<PlanaSidebarTarget, "environmentId" | "deskProjects"> & {
    app: PropertyApp | null | undefined;
  },
  canOperate: boolean,
  onNavigate?: () => void,
) {
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  const visibleChats = useVisibleCaseChats(environmentId);
  const listsLinkedThreads =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueLinkedThreads === true;
  return async (project: ProjectCase) => {
    if (!app) return;
    appAtomRegistry.set(planaSidebarView(environmentId, app.id), openProjectView(project));
    if (!canOperate) return;
    const isCurrent = beginProjectNavigation(router, environmentId, app.id);
    onNavigate?.();
    if (!app.showPropertyTool) {
      const key = caseIssueKey(app.id, project);
      const linked = listsLinkedThreads
        ? await Effect.runPromise(
            awaitAtomResult(
              appAtomRegistry,
              issueEnvironment.linkedThreads({ environmentId, input: key }),
            ).pipe(Effect.orElseSucceed(() => null)),
          )
        : null;
      if (!isCurrent()) return;
      const chats = visibleChats(key, linked?.threads);
      const saved =
        chats.length > 1 && app.id === municipalApp && project.desk === permitDesk
          ? await Effect.runPromise(
              awaitAtomResult(
                appAtomRegistry,
                municipalAssessments(environmentId, project.key),
              ).pipe(Effect.orElseSucceed(() => null)),
            )
          : null;
      if (!isCurrent()) return;
      const assessments = savedAssessments(saved?.structuredContent);
      const existing =
        chats.find((chat) => isWatchingAssessment(scopeThreadRef(environmentId, chat.id))) ??
        assessments
          .map((a) => chats.find((chat) => a.assessmentId.endsWith("-" + chat.id)))
          .find((chat) => chat !== undefined) ??
        chats[0];
      if (existing) {
        await router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: existing.id },
        });
        return;
      }
    }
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
      search: { args: casePageArgs(app, project.desk, project.key) },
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
    !!target.app.showPropertyTool,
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
                {app.showPropertyTool ? <T>Projects</T> : <T>Cases</T>}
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
          {app.showPropertyTool && (properties.supportsUpdates || properties.unavailable) && (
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
        {app.showPropertyTool ? <T>No deleted projects.</T> : <T>No deleted cases.</T>}
      </EmptyRow>
    );
  return (
    <ul className="mt-2 divide-y divide-border">
      {projects.items.map((project) => (
        <li key={JSON.stringify([project.desk, project.key])}>
          <Button variant="ghost" disabled={!canOperate} onClick={() => openProject(project)}>
            <FolderIcon />
            <span className="truncate">
              {app.showPropertyTool
                ? project.title
                : `${caseDisplayKey(project)} · ${project.title}`}
            </span>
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

function PropertyRow({
  star,
  supportsUpdates,
  target,
  property,
  project,
  onNavigate,
}: {
  star?: ReactNode;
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
        pageTool={ref.pageTool}
        args={ref.arguments}
        readOnly={isReadOnlyPageTool(target.apps, ref.pageTool)}
        icon={<Building2Icon className="size-4" />}
        label={property.title}
        detail={property.subtitle ?? undefined}
        onClick={onNavigate}
        onContextMenu={showMenu && !saving ? row.onContextMenu : undefined}
        action={
          <>
            {star}
            {showMenu && (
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
            )}
          </>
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
    readonly onNavigate?: () => void;
    readonly onClose: () => void;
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
  const router = useRouter();
  const existing = props.kind === "property" ? props.property : props.project;
  const [name, setName] = useState(existing?.title ?? "");
  const project = props.kind === "project" ? props.project : undefined;
  const [initial] = useState(() => ({
    name: existing?.title,
    body: project?.body ?? "",
    details: project?.projectDetails,
  }));
  const [body, setBody] = useState(initial.body);
  const [details, setDetails] = useState(initial.details);
  const [saving, setSaving] = useState(false);
  const detailsChanged =
    details?.lead !== initial.details?.lead ||
    details?.start !== initial.details?.start ||
    details?.end !== initial.details?.end;
  const disabled =
    saving ||
    !name.trim() ||
    (name.trim() === initial.name && body === initial.body && !detailsChanged);
  const [error, setError] = useState<string | null>(null);
  const property = props.kind === "property";
  const label = property ? gt`Property name or designation` : gt`Project name`;
  const { environmentId, app } = props.target;
  const openProperty = (id: string) => {
    if (!app.showPropertyTool) return;
    props.onClose();
    props.onNavigate?.();
    void router.navigate({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId, pageTool: app.showPropertyTool },
      search: { args: { id } },
    });
  };
  const submit = async () => {
    if (disabled) return;
    setSaving(true);
    setError(null);
    if (props.kind === "property") {
      if (!props.property) {
        const id = await createProperty(appAtomRegistry, environmentId, app, name.trim());
        if (id) return openProperty(id);
        setError(gt`Could not create property.`);
      } else {
        const saved = await saveProperty(appAtomRegistry, environmentId, app, {
          id: props.property.id,
          title: name.trim(),
        });
        if (saved) return props.onClose();
        setError(gt`Could not update property.`);
      }
    } else if (props.project) {
      const change = {
        action: "update",
        ...(name.trim() !== initial.name && { title: name.trim() }),
        ...(body !== initial.body && { body }),
        ...(detailsChanged && details && { projectDetails: details }),
      } as const;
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
  const nameField = (
    <Input
      id={formId + "-name"}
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
  );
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
            {details
              ? gt`Edit project`
              : existing
                ? gt`Rename`
                : property
                  ? gt`New property`
                  : gt`New project`}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {details && <label htmlFor={formId + "-name"}>{label}</label>}
            {nameField}
            {details && (
              <>
                <label className="grid gap-1.5">
                  {gt`Description`}
                  <Textarea
                    rows={4}
                    disabled={saving}
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                  />
                </label>
                <label className="grid gap-1.5">
                  {gt`Project lead`}
                  <Input
                    disabled={saving}
                    maxLength={160}
                    value={details.lead}
                    onChange={(event) => setDetails({ ...details, lead: event.target.value })}
                  />
                </label>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="grid gap-1.5">
                    {gt`Start date`}
                    <Input
                      type="date"
                      disabled={saving}
                      value={details.start}
                      onChange={(event) => setDetails({ ...details, start: event.target.value })}
                    />
                  </label>
                  <label className="grid gap-1.5">
                    {gt`End date`}
                    <Input
                      type="date"
                      min={details.start || undefined}
                      disabled={saving}
                      value={details.end}
                      onChange={(event) => setDetails({ ...details, end: event.target.value })}
                    />
                  </label>
                </div>
              </>
            )}
          </form>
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
          <Button type="submit" form={formId} disabled={disabled}>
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

function useLooseChats(props: {
  readonly environmentId: EnvironmentId;
  readonly appId: string | null | undefined;
  readonly onNavigate: () => void;
}) {
  const { environmentId, appId } = props;
  const gt = useGT();
  const [requested, setRequested] = useState<number | null>(null);
  const shells = useQuietThreadShells();
  const chatActions = useChatActions(environmentId);
  const chats = looseChats(shells, environmentId, appId);
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId, projectIds: null }],
    expanded: requested !== null,
    visibleCount: requested ?? 0,
  });
  useOlderSettledShelfGrowth(shelf, chats);
  const hasMore =
    shelf.environments.get(environmentId)?.pages.frontier != null &&
    shelf.unloadedCount(shells) > 0;
  const route = useThreadRouteTarget();
  const chatEntry = (chat: Chat): SidebarEntry => ({
    target: { kind: "chat", id: chat.id, title: chat.title },
    id: "chat:" + chat.id,
    title: chat.title,
    active: route?.kind === "server" && route.threadRef.threadId === chat.id,
    render: (visit, star) => (
      <ChatRow
        environmentId={environmentId}
        chat={chat}
        actions={chatActions}
        star={star}
        onNavigate={() => {
          visit();
          props.onNavigate();
        }}
      />
    ),
  });
  return {
    entries: chats.map(chatEntry),
    chatEntry,
    section: "chats",
    title: gt`Chats`,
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
            else setRequested(chats.length + LOOSE_CHAT_LIMIT);
          }}
        />
      ) : null,
    empty: !hasMore && !shelf.loading && !shelf.failed && (
      <EmptyRow>
        <T>No chats outside a project.</T>
      </EmptyRow>
    ),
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

type RootProps = { readonly target: PlanaSidebarTarget; readonly onNavigate: () => void };
function usePropertyEntries(props: RootProps) {
  const { target } = props;
  const { environmentId, app } = target;
  const gt = useGT();
  const properties = usePropertyList(target);
  const activePageArgs = useActiveAppPageArgs(environmentId);
  const activeArgs = app.showPropertyTool ? activePageArgs(app.showPropertyTool) : null;
  const id = activeArgs?.["id"];
  const activeId = typeof id === "string" && deepEqual(activeArgs, { id }) ? id : null;
  const propertyEntry = (
    property: PropertySelection & { subtitle?: string | null | undefined },
  ): SidebarEntry => ({
    target: { kind: "property", id: property.id, title: property.title },
    id: "property:" + property.id,
    title: [property.title, property.subtitle].join(" "),
    active: property.id === activeId,
    render: (visit, star) => (
      <PropertyRow
        supportsUpdates={properties.supportsUpdates}
        target={target}
        property={property}
        star={star}
        onNavigate={() => {
          visit();
          props.onNavigate();
        }}
      />
    ),
  });
  return {
    entries: properties.items.map(propertyEntry),
    propertyEntry,
    title: gt`Properties`,
    more: properties.more && <ActionRow {...properties.more} />,
    empty: properties.loading ? (
      <LoadingRows />
    ) : (
      <EmptyRow>
        <T>No properties yet.</T>
      </EmptyRow>
    ),
  };
}

function SignedInRoot(props: RootProps) {
  const { userId, orgId } = usePlanaAuth();
  return <RootView key={JSON.stringify([userId, orgId])} {...props} account={[userId, orgId]} />;
}

function NewCaseAction({ target, pageTool }: { target: PlanaSidebarTarget; pageTool: string }) {
  const { environmentId, app } = target;
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const policy = useManagedPolicy(environmentId);
  const [folder, setFolder] = useState<string | null>(null);
  if (!isManagedExecutor(settings, policy) || !isPlanaAuthConfigured() || !resolvePolicyApiUrl())
    return null;
  const label = gt`New case`;
  return (
    <>
      <Button
        aria-label={label}
        title={label}
        size="icon-xs"
        variant="ghost"
        onClick={() => setFolder("Projects/" + randomUUID())}
      >
        <PlusIcon className="size-3.5" />
      </Button>
      {folder && (
        <MunicipalCaseDialog
          environmentId={environmentId}
          app={app.id}
          pageTool={pageTool}
          folder={folder}
          close={() => setFolder(null)}
        />
      )}
    </>
  );
}

function RootView(props: RootProps & { account?: readonly (string | null)[] }) {
  const { target } = props;
  const shortcuts = useSidebarShortcuts(
    JSON.stringify([props.account, target.environmentId, target.app.id]),
  );
  const { environmentId, app } = target;
  const gt = useGT();
  const [creating, setCreating] = useState<"project" | "property" | null>(null);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const cases = useAppItems(target, `${app.id}.cases.list`, OPEN_PROJECTS, decodeProjectCases);
  const properties = usePropertyEntries(props);
  const link = useAppPageLink(environmentId);
  const createLink =
    app.showPropertyTool && target.createPropertyRow
      ? link(app.showPropertyTool, props.onNavigate, { row: target.createPropertyRow })
      : null;
  const openProject = useOpenProject(target, canOperate, props.onNavigate);
  const chats = useLooseChats({ environmentId, appId: app.id, onNavigate: props.onNavigate });
  const projectEntry = (project: ProjectCase): SidebarEntry => ({
    target: {
      kind: "project",
      desk: project.desk,
      key: project.key,
      title: project.title,
    },
    id: JSON.stringify(["project", project.desk, project.key]),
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
  });
  const projects = cases.items.map(projectEntry);
  const loaded = new Map(
    [...projects, ...properties.entries, ...chats.entries].map((entry) => [entry.id, entry]),
  );
  // Only fall back to a saved shortcut while the list can still contain unseen rows.
  const favorites = shortcuts.favorites.flatMap<SidebarEntry>(({ id, target: saved }) => {
    const live = loaded.get(id);
    if (live) return [live];
    switch (saved.kind) {
      case "project":
        // A saved target cannot prove the project still exists. Only live rows may start drafts.
        if (!cases.more) return [];
        return [
          {
            id,
            target: saved,
            title: saved.title,
            render: (visit, star) => (
              <PageRow
                environmentId={environmentId}
                pageTool={app.showCaseTool}
                args={casePageArgs(app, saved.desk, saved.key)}
                readOnly={isReadOnlyPageTool(target.apps, app.showCaseTool)}
                icon={<FolderIcon className="size-4" />}
                label={saved.title}
                action={star}
                onClick={() => {
                  visit();
                  props.onNavigate();
                }}
              />
            ),
          },
        ];
      case "property":
        return properties.more ? [properties.propertyEntry(saved)] : [];
      case "chat":
        return chats.more ? [chats.chatEntry(saved)] : [];
    }
  });
  const overviewLink = (pageTool: string | null | undefined) =>
    pageTool ? (
      <PageRow
        environmentId={environmentId}
        pageTool={pageTool}
        readOnly={isReadOnlyPageTool(target.apps, pageTool)}
        icon={<ChevronRightIcon className="size-4" />}
        label={gt`Show all`}
        onClick={props.onNavigate}
      />
    ) : null;
  return (
    <>
      {creating ? (
        <ItemDialog
          kind={creating}
          onNavigate={props.onNavigate}
          target={target}
          onClose={() => setCreating(null)}
          onCreate={openProject}
        />
      ) : null}
      {!app.showPropertyTool && app.overviewTool && (
        <SidebarGroup>
          <SidebarMenu>
            <PageRow
              environmentId={environmentId}
              pageTool={app.overviewTool}
              readOnly={isReadOnlyPageTool(target.apps, app.overviewTool)}
              icon={<LayoutDashboardIcon className="size-4" />}
              label={gt`Case dashboard`}
              onClick={props.onNavigate}
            />
          </SidebarMenu>
        </SidebarGroup>
      )}
      {favorites.length > 0 && (
        <SidebarCollection
          section="favorites"
          title={gt`Favorites`}
          shortcuts={shortcuts}
          entries={favorites}
        />
      )}
      <SidebarCollection
        section="projects"
        title={app.showPropertyTool ? gt`Projects` : gt`Cases`}
        shortcuts={shortcuts}
        entries={projects}
        action={
          app.showPropertyTool ? (
            <Button
              aria-label={gt`New project`}
              size="icon-xs"
              variant="ghost"
              disabled={!canOperate}
              onClick={() => setCreating("project")}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          ) : canOperate && target.server === "executor" && app.overviewTool ? (
            <NewCaseAction key={app.id} target={target} pageTool={app.overviewTool} />
          ) : null
        }
        showAll={app.showPropertyTool ? overviewLink(app.overviewTool) : undefined}
        more={cases.more && <ActionRow {...cases.more} />}
        empty={
          cases.loading ? (
            <LoadingRows />
          ) : (
            <EmptyRow>
              {app.showPropertyTool ? <T>No open projects.</T> : <T>No open cases.</T>}
            </EmptyRow>
          )
        }
        after={<ClosedProjects target={target} onOpen={openProject} />}
      />
      {app.showPropertyTool && (
        <SidebarCollection
          section="properties"
          {...properties}
          shortcuts={shortcuts}
          showAll={overviewLink(app.propertyOverviewTool)}
          action={
            <Button
              aria-label={gt`New property`}
              title={gt`New property`}
              size="icon-xs"
              variant="ghost"
              disabled={!canOperate || (!createLink && target.loadingPropertyRow)}
              {...(createLink
                ? { render: createLink.render }
                : { onClick: () => setCreating("property") })}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          }
        />
      )}
      <AppsSection target={target} onNavigate={props.onNavigate} />
      <PlanaSharedChats />
      <SidebarCollection {...chats} shortcuts={shortcuts} />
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
  const isCase = !app.showPropertyTool;
  const update = async (change: ProjectLifecycleChange) => {
    if (saving) return;
    const location = router.state.location;
    if (change.action === "delete") {
      const confirmed = await requestConfirmDialog(
        [
          isCase ? gt`Delete case?` : gt`Delete project?`,
          isCase ? `${caseDisplayKey(project)} · ${project.title}` : project.title,
          isCase
            ? gt`This case will move to Trash for everyone in your organization. You can restore it in Settings → Organization → Trash.`
            : gt`This project will be removed for everyone in your organization. Its chats, files and property links will be kept. You can restore it in Settings → Organization → Trash.`,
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
        {isCase ? <T>Restore case</T> : <T>Restore project</T>}
      </Button>
    ) : null;
  }
  const open = project.state.category === "open";
  const next = nextProjectState(project);
  const canDelete = project.supportsProjectDeletion && canRestore;
  if (isCase && !canDelete) return null;
  return (
    <>
      <RowMenu
        menu={menu}
        label={isCase ? gt`Case actions` : gt`Project actions`}
        disabled={saving}
      >
        {!isCase && (
          <MenuItem onClick={() => setRenaming(true)}>
            {project.projectDetails ? gt`Edit project` : <T>Rename</T>}
          </MenuItem>
        )}
        {!isCase && next && (
          <MenuItem onClick={() => void update({ action: "setState", state: next.name })}>
            {open ? <T>Close project</T> : <T>Reopen project</T>}
          </MenuItem>
        )}
        {canDelete && (
          <>
            {!isCase && <MenuSeparator />}
            <MenuItem variant="destructive" onClick={() => void update({ action: "delete" })}>
              {isCase ? <T>Delete case</T> : <T>Delete project</T>}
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

function CaseDocuments({
  target,
  caseKey,
  chat,
  onNavigate,
}: {
  target: PlanaSidebarTarget;
  caseKey: string;
  chat: Chat;
  onNavigate: () => void;
}) {
  const { environmentId, app } = target;
  const files = useAppItems(
    target,
    app.id + ".files.list",
    { desk: permitDesk, caseKey },
    caseDocuments,
  );
  if (!files.items.length && !files.more && !files.unavailable) return null;
  return (
    <SidebarSection section="case-documents" title={<T>Files</T>}>
      <SidebarMenu>
        {files.unavailable && (
          <EmptyRow>
            <T>Unavailable</T>
          </EmptyRow>
        )}
        {files.items.map(({ key, name }) => {
          const label = caseFileName(name);
          return (
            <ActionRow
              key={key}
              icon={<FileTextIcon className="size-4" />}
              label={label}
              onClick={() => {
                useRightPanelStore
                  .getState()
                  .openProjectFile(scopeThreadRef(environmentId, chat.id), {
                    appId: app.id,
                    desk: permitDesk,
                    caseKey,
                    key,
                    name: label,
                  });
                onNavigate();
              }}
            />
          );
        })}
        {files.more && <ActionRow {...files.more} />}
      </SidebarMenu>
    </SidebarSection>
  );
}

const ProjectFilePreview = lazy(() => import("./ProjectFilePreview"));

function AssessmentHistory({
  chats,
  activeChat,
  onNavigate,
  target,
  caseKey,
}: {
  chats: readonly Chat[];
  activeChat: Chat | undefined;
  onNavigate: () => void;
  target: PlanaSidebarTarget;
  caseKey: string;
}) {
  const { environmentId, app } = target;
  const router = useRouter();
  const gt = useGT();
  const launch = useLaunchAssessment(environmentId, app.id);
  const [selected, setSelected] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const request = useRef<string | null>(null);
  const result = useEnvironmentQuery(municipalAssessments(environmentId, caseKey));
  const saved = savedAssessments(result.data?.structuredContent);
  const active = saved.find((item) => item.assessmentId === selected);
  const [preview, setPreview] = useState<ProjectFileTarget | null>(null);
  const files = useAppItems(
    target,
    app.id + ".files.list",
    { desk: permitDesk, caseKey },
    caseFiles,
    !!active,
  );
  const renderFile = (path: string, label: string) => {
    // Shared answers can reference the author's private scratch files. Only open exact case paths.
    const file = files.items.find(
      (item) => path === item.key.replace(/^orgs\/[^/]+\//, SANDBOX_FILES_ROOT + "/"),
    );
    if (!file)
      return (
        <span>
          {label} {files.loading ? "…" : <T>Unavailable</T>}
        </span>
      );
    const fileTarget = {
      appId: app.id,
      desk: permitDesk,
      caseKey,
      key: file.key,
      name: caseFileName(file.name),
    };
    return (
      <Button
        variant="link"
        size="sm"
        onClick={() => {
          if (!activeChat) return setPreview(fileTarget);
          useRightPanelStore
            .getState()
            .openProjectFile(scopeThreadRef(environmentId, activeChat.id), fileTarget);
          setSelected(null);
          onNavigate();
        }}
      >
        {label}
      </Button>
    );
  };
  const label = (id: string) => {
    if (id.startsWith("initial-")) return gt`Initial assessment`;
    const timestamp = Number(id.split("-")[1]);
    return Number.isFinite(timestamp)
      ? new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
      : gt`Assessment`;
  };
  const startReview = async () => {
    if (starting) return;
    setStarting(true);
    // Keep the command id until the launch is confirmed, even if the response is lost.
    if (request.current === null) request.current = randomUUID();
    try {
      const current = await Effect.runPromise(
        awaitAtomResult(appAtomRegistry, projectCaseRead(environmentId, app, permitDesk, caseKey), {
          refresh: true,
        }),
      );
      const [project] = decodeProjectCase(current?.structuredContent);
      if (
        project?.key === caseKey &&
        !project.deletedAt &&
        (await launch(current?.structuredContent, request.current, true))
      ) {
        request.current = null;
      }
    } catch {
      // The same request can be retried from this action.
    }
    setStarting(false);
    if (request.current !== null) {
      toastManager.add({ type: "error", title: gt`Could not start the assessment.` });
    }
  };
  return (
    <SidebarSection section="case-assessments" title={<T>Assessments</T>}>
      <SidebarMenu>
        <ActionRow
          icon={<PlusIcon className="size-4" />}
          label={gt`New assessment`}
          disabled={starting}
          onClick={() => void startReview()}
        />
        {saved.map((item) => (
          <ActionRow
            key={item.assessmentId}
            icon={<FileTextIcon className="size-4" />}
            label={label(item.assessmentId)}
            onClick={() => {
              const chat = chats.find((c) => item.assessmentId.endsWith("-" + c.id));
              if (!chat) return setSelected(item.assessmentId);
              onNavigate();
              void router.navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId: chat.id },
              });
            }}
          />
        ))}
      </SidebarMenu>
      {active && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setPreview(null);
              setSelected(null);
            }
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{label(active.assessmentId)}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              {preview ? (
                <div className="h-[60vh]">
                  <Suspense fallback={null}>
                    <ProjectFilePreview
                      environmentId={environmentId}
                      file={preview}
                      onClose={() => setPreview(null)}
                    />
                  </Suspense>
                </div>
              ) : (
                <>
                  <ChatMarkdown
                    text={active.assessment}
                    cwd={SANDBOX_FILES_ROOT}
                    renderFileReference={renderFile}
                  />
                  {files.more && (
                    <Button
                      variant="outline"
                      disabled={files.more.disabled}
                      onClick={files.more.onClick}
                    >
                      {files.more.label}
                    </Button>
                  )}
                </>
              )}
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      )}
    </SidebarSection>
  );
}

function LinkedProperties({
  target,
  project,
  onNavigate,
}: RootProps & { readonly project: ProjectCase }) {
  const { supportsUpdates } = usePropertyList(target);
  return project.properties?.map((property) => (
    <PropertyRow
      key={property.id}
      supportsUpdates={supportsUpdates}
      target={target}
      property={property}
      project={project}
      onNavigate={() => {
        appAtomRegistry.set(
          planaSidebarView(target.environmentId, target.app.id),
          openProjectView(project),
        );
        onNavigate();
      }}
    />
  ));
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
  const visibleChats = useVisibleCaseChats(environmentId);
  const chatActions = useChatActions(environmentId);
  const chats = key === null ? [] : visibleChats(key, linked?.threads);
  const route = useThreadRouteTarget();
  const activeChat =
    route?.kind === "server" && route.threadRef.environmentId === environmentId
      ? chats.find((chat) => chat.id === route.threadRef.threadId)
      : undefined;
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

  const caseArgs = casePageArgs(app, props.desk, props.caseKey);
  const caseReadOnly = isReadOnlyPageTool(target.apps, app.showCaseTool);
  const prefetchCase = () =>
    prefetchAppPage(caseReadOnly, {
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
            label={app.showPropertyTool ? gt`All projects` : gt`Case dashboard`}
            onClick={backToProjects}
            onPrefetch={prefetchOverview}
          />
        </SidebarMenu>
        <div className="flex flex-col items-start gap-1 px-2 pt-1.5 pb-2">
          <div
            className="group/menu-item flex w-full items-start justify-between gap-1"
            onContextMenu={row.onContextMenu}
          >
            {canOperate && project?.supportsCompactView && chat ? (
              <button
                type="button"
                className="wrap-anywhere min-w-0 pointer-coarse:py-2 rounded-sm text-left font-semibold text-sm leading-tight outline-hidden ring-ring hover:underline focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => void startChat()}
              >
                {project.title}
              </button>
            ) : canOperate ? (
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
          {project && app.showPropertyTool && (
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
        {project && !project.supportsCompactView && (
          <SidebarMenu>
            <PageRow
              environmentId={environmentId}
              pageTool={app.showCaseTool}
              args={caseArgs}
              readOnly={caseReadOnly}
              icon={<LayoutDashboardIcon className="size-4" />}
              label={gt`Overview`}
              onClick={props.onNavigate}
            />
          </SidebarMenu>
        )}
      </SidebarGroup>
      <ProjectApps
        title={project?.title ?? props.title}
        target={target}
        desk={props.desk}
        caseKey={props.caseKey}
        onNavigate={props.onNavigate}
      />
      {canOperate && app.id === municipalApp && props.desk === permitDesk && (
        <>
          <AssessmentHistory
            target={target}
            activeChat={activeChat}
            caseKey={props.caseKey}
            chats={chats}
            onNavigate={props.onNavigate}
          />
          {activeChat && (
            <CaseDocuments
              target={target}
              caseKey={props.caseKey}
              chat={activeChat}
              onNavigate={props.onNavigate}
            />
          )}
        </>
      )}
      <SidebarSection section="project-chats" title={<T>Chats</T>}>
        <SidebarMenu>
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
          {chats.map((chat) => (
            <ChatRow
              key={chat.id}
              environmentId={environmentId}
              chat={chat}
              actions={chatActions}
              onNavigate={props.onNavigate}
            />
          ))}
        </SidebarMenu>
      </SidebarSection>
      {app.showPropertyTool && (
        <SidebarSection
          section="project-properties"
          title={<T>Properties</T>}
          action={properties.length > 0 ? linkProperty : null}
        >
          {properties.length === 0 && linkProperty ? (
            <div className="px-2 py-1">{linkProperty}</div>
          ) : null}
          <SidebarMenu>
            {project && properties.length > 0 && (
              <LinkedProperties target={target} project={project} onNavigate={props.onNavigate} />
            )}
            {project && properties.length === 0 && !linkProperty ? (
              <EmptyRow>
                <T>No linked properties.</T>
              </EmptyRow>
            ) : null}
          </SidebarMenu>
        </SidebarSection>
      )}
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
          hideManageApps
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
  ) : isPlanaAuthConfigured() ? (
    <SignedInRoot key={target.environmentId} target={target} onNavigate={props.onNavigate} />
  ) : (
    <RootView key={target.environmentId} target={target} onNavigate={props.onNavigate} />
  );
}
