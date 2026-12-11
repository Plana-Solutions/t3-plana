import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type McpAppPagesApp,
  type ScopedProjectRef,
  type ServerSettings,
} from "@t3tools/contracts";
import { Link, useMatchRoute, useRouter, useSearch } from "@tanstack/react-router";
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
import { Fragment, useState, type ReactNode } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { ManageAppsButton } from "../mcpAppPages/McpAppPagesSidebarGroup";
import { formatAppPageTitle } from "../mcpAppPages/pageLabels";
import { mcpAppPages } from "../mcpAppPages/state";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useHiddenThreadKeys,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { issueEnvironment } from "../state/issues";
import { useEnvironmentQuery } from "../state/query";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import {
  caseDisplayKey,
  caseIssueKey,
  decodeProjectCase,
  decodeProjectCases,
  decodeProjectFiles,
  decodeProperties,
  findPropertyApp,
  looseChats,
  openProjectView,
  projectChats,
  ROOT_VIEW,
  safeHttpsUrl,
  type ProjectCase,
  type ProjectFileRow,
  type PropertyApp,
} from "./projectSidebar.logic";
import { appTool, caseLinks, planaSidebarView, presignProjectFile } from "./projectSidebarState";

const NO_SETTINGS = Atom.make<ServerSettings | null>(null).pipe(
  Atom.withLabel("plana:sidebar:no-settings"),
);
const NO_LINKED_THREADS: ReadonlyArray<never> = [];
const LOOSE_CHAT_LIMIT = 20;
const CLOSED_PROJECT_LIMIT = 50;

interface PlanaSidebarTarget {
  readonly environmentId: EnvironmentId;
  readonly app: PropertyApp;
  readonly otherApps: ReadonlyArray<McpAppPagesApp>;
  /** Every app of the pages server, hidden ones included, for the Manage apps switches. */
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly hidden: ReadonlyArray<string>;
  readonly server: string;
  /** The T3 project chats run in. Customers never see it. */
  readonly projectRef: ScopedProjectRef;
}

/**
 * The Plana sidebar takes over when the pages server shows a property app and the environment has
 * a project for chats to run in. Hiding the app in Settings turns it off.
 */
export function usePlanaSidebar(
  defaultProjectRef: ScopedProjectRef | null,
): PlanaSidebarTarget | null {
  const environmentId = useAtomValue(globalEnvironmentIdAtom);
  const pages = useEnvironmentQuery(
    environmentId === null ? null : mcpAppPages.pages({ environmentId, input: {} }),
  ).data;
  const settings = useAtomValue(
    environmentId === null ? NO_SETTINGS : serverEnvironment.settingsValueAtom(environmentId),
  );
  const projects = useProjects();
  if (environmentId === null || pages?._tag !== "ready") return null;
  const hidden = settings?.mcpAppPages.hidden ?? [];
  const shown = pages.apps.filter((app) => !hidden.includes(app.id));
  const app = findPropertyApp(shown);
  if (app === null) return null;
  const projectId =
    defaultProjectRef?.environmentId === environmentId
      ? defaultProjectRef.projectId
      : projects.find((project) => project.environmentId === environmentId)?.id;
  if (projectId === undefined) return null;
  return {
    environmentId,
    app,
    otherApps: shown.filter((other) => other.id !== app.id),
    apps: pages.apps,
    hidden,
    server: pages.server,
    projectRef: scopeProjectRef(environmentId, projectId),
  };
}

function SectionLabel(props: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <div className="flex h-7 items-center justify-between px-2">
      <h2 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
        {props.children}
      </h2>
      {props.action}
    </div>
  );
}

function EmptyRow(props: { readonly children: ReactNode }) {
  return <p className="px-2 py-1 text-muted-foreground text-xs">{props.children}</p>;
}

function PageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly onClick?: () => void;
}) {
  const matchRoute = useMatchRoute();
  const { args: openArgs, row: openRow } = useSearch({ strict: false });
  const canOpenPages = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const isActive =
    (openRow ?? null) === null &&
    matchRoute({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId: props.environmentId, pageTool: props.pageTool },
    }) !== false &&
    JSON.stringify(openArgs ?? {}) === JSON.stringify(props.args ?? {});
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        disabled={!canOpenPages}
        isActive={isActive}
        {...(canOpenPages
          ? {
              render: (
                <Link
                  to="/$environmentId/pages/$pageTool"
                  params={{ environmentId: props.environmentId, pageTool: props.pageTool }}
                  search={props.args === undefined ? {} : { args: props.args }}
                  onClick={props.onClick}
                />
              ),
            }
          : {})}
      >
        {props.icon}
        <span className="min-w-0 flex-1 truncate">{props.label}</span>
        {props.detail === undefined ? null : (
          <span className="shrink-0 text-muted-foreground text-xs">{props.detail}</span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ChatRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ReturnType<typeof looseChats>[number]["id"];
  readonly title: string;
  readonly onNavigate: () => void;
}) {
  const matchRoute = useMatchRoute();
  const isActive =
    matchRoute({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId: props.threadId },
    }) !== false;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        isActive={isActive}
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: props.environmentId, threadId: props.threadId }}
            onClick={props.onNavigate}
          />
        }
      >
        <MessageSquareIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{props.title}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ActionRow(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        disabled={props.disabled}
        aria-expanded={props.expanded}
        onClick={props.onClick}
      >
        {props.icon}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{props.label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function AppsSection(props: {
  readonly target: PlanaSidebarTarget;
  readonly onNavigate: () => void;
}) {
  const { environmentId } = props.target;
  const matchRoute = useMatchRoute();
  const canOpenPages = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openRow = useSearch({ strict: false }).row ?? null;
  const isRowOpen = (pageTool: string, rowId: string) =>
    openRow === rowId &&
    matchRoute({ to: "/$environmentId/pages/$pageTool", params: { environmentId, pageTool } }) !==
      false;
  return (
    <SidebarGroup>
      <SectionLabel
        action={
          <ManageAppsButton
            environmentId={environmentId}
            server={props.target.server}
            apps={props.target.apps}
            hidden={props.target.hidden}
          />
        }
      >
        <T>Apps</T>
      </SectionLabel>
      <SidebarMenu>
        {props.target.otherApps.map((app) => (
          <Fragment key={app.id}>
            {app.pages
              .filter((page) => page.sidebar)
              .map((page) => (
                <PageRow
                  key={page.pageTool}
                  environmentId={environmentId}
                  pageTool={page.pageTool}
                  icon={<AppWindowIcon className="size-4" />}
                  label={formatAppPageTitle(page.title, page.pageTool)}
                  onClick={props.onNavigate}
                />
              ))}
            {app.rows.map((row) => (
              <SidebarMenuItem key={`${row.pageTool}:${row.id}`}>
                <SidebarMenuButton
                  size="sm"
                  disabled={!canOpenPages}
                  isActive={isRowOpen(row.pageTool, row.id)}
                  {...(canOpenPages
                    ? {
                        render: (
                          <Link
                            to="/$environmentId/pages/$pageTool"
                            params={{ environmentId, pageTool: row.pageTool }}
                            search={{ row: row.id }}
                            onClick={props.onNavigate}
                          />
                        ),
                      }
                    : {})}
                >
                  <AppWindowIcon className="size-4" />
                  <span className="min-w-0 flex-1 truncate">{row.title}</span>
                  {row.subtitle === undefined ? null : (
                    <span className="shrink-0 truncate text-muted-foreground text-xs">
                      {row.subtitle}
                    </span>
                  )}
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </Fragment>
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}

function useAppItems<A>(
  target: PlanaSidebarTarget,
  name: string,
  args: Readonly<Record<string, unknown>>,
  decode: (structured: unknown) => ReadonlyArray<A>,
): { readonly items: ReadonlyArray<A>; readonly loading: boolean } {
  const result = useAtomValue(appTool(target.environmentId, target.app.showCaseTool, name, args));
  return {
    items: decode(AsyncResult.getOrElse(result, () => null)),
    loading: AsyncResult.isInitial(result) || (result._tag !== "Success" && result.waiting),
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

/** Asked for only once opened, so the root view costs one list call. */
function ClosedProjects(props: {
  readonly target: PlanaSidebarTarget;
  readonly onOpen: (project: ProjectCase) => void;
}) {
  const closed = useAppItems(
    props.target,
    `${props.target.app.id}.cases.list`,
    { state: "closed", limit: CLOSED_PROJECT_LIMIT },
    decodeProjectCases,
  );
  return (
    <>
      {closed.items.map((project) => (
        <ProjectRow key={project.key} project={project} onOpen={props.onOpen} />
      ))}
      {closed.items.length === 0 && !closed.loading ? (
        <EmptyRow>
          <T>No closed projects.</T>
        </EmptyRow>
      ) : null}
    </>
  );
}

/** A chat in no project. The handler may reuse a draft opened in a project, so its case is dropped. */
export async function startLooseChat(
  handleNewThread: ReturnType<typeof useNewThreadHandler>,
  target: PlanaSidebarTarget,
  options?: Parameters<ReturnType<typeof useNewThreadHandler>>[1],
) {
  const started = await handleNewThread(target.projectRef, options);
  if (started !== null) {
    caseLinks.clear(appAtomRegistry, scopeThreadRef(target.environmentId, started.threadId));
  }
}

function RootView(props: {
  readonly target: PlanaSidebarTarget;
  readonly cases: ReadonlyArray<ProjectCase>;
  readonly casesLoading: boolean;
  readonly onNavigate: () => void;
}) {
  const { target } = props;
  const { environmentId, app } = target;
  const gt = useGT();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const properties = useAppItems(target, `${app.id}.properties.list`, {}, decodeProperties);
  const chats = looseChats(useQuietThreadShells(), environmentId, app.id).slice(
    0,
    LOOSE_CHAT_LIMIT,
  );
  const [showClosed, setShowClosed] = useState(false);

  const openProject = (project: ProjectCase) => {
    appAtomRegistry.set(planaSidebarView(environmentId, app.id), openProjectView(project));
    if (!canOperate) return;
    props.onNavigate();
    void router.navigate({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId, pageTool: app.showCaseTool },
      search: { args: { key: project.key } },
    });
  };
  const newProject = () => {
    props.onNavigate();
    void startLooseChat(handleNewThread, target, { prompt: gt`New project: ` });
  };

  return (
    <>
      <SidebarGroup>
        <SectionLabel
          action={
            <Button
              aria-label={gt`New project`}
              size="icon-xs"
              variant="ghost"
              disabled={!canOperate}
              onClick={newProject}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          }
        >
          <T>Projects</T>
        </SectionLabel>
        <SidebarMenu>
          {props.cases.map((project) => (
            <ProjectRow key={project.key} project={project} onOpen={openProject} />
          ))}
          {props.cases.length === 0 && !props.casesLoading ? (
            <EmptyRow>
              <T>No open projects.</T>
            </EmptyRow>
          ) : null}
          <ActionRow
            icon={
              showClosed ? (
                <ChevronDownIcon className="size-4" />
              ) : (
                <ChevronRightIcon className="size-4" />
              )
            }
            label={gt({ context: "projects that are closed" })`Closed`}
            expanded={showClosed}
            onClick={() => setShowClosed(!showClosed)}
          />
          {showClosed ? <ClosedProjects target={target} onOpen={openProject} /> : null}
        </SidebarMenu>
      </SidebarGroup>
      <SidebarGroup>
        <SectionLabel>
          <T>Properties</T>
        </SectionLabel>
        <SidebarMenu>
          {properties.items.map((property) => (
            <PageRow
              key={property.id}
              environmentId={environmentId}
              pageTool={app.showPropertyTool}
              args={{ id: property.id }}
              icon={<Building2Icon className="size-4" />}
              label={property.title}
              detail={property.subtitle ?? undefined}
              onClick={props.onNavigate}
            />
          ))}
          {properties.items.length === 0 && !properties.loading ? (
            <EmptyRow>
              <T>No properties yet.</T>
            </EmptyRow>
          ) : null}
        </SidebarMenu>
      </SidebarGroup>
      <AppsSection target={target} onNavigate={props.onNavigate} />
      <SidebarGroup>
        <SectionLabel>
          <T>Chats</T>
        </SectionLabel>
        <SidebarMenu>
          {chats.map((chat) => (
            <ChatRow
              key={chat.id}
              environmentId={environmentId}
              threadId={chat.id}
              title={chat.title}
              onNavigate={props.onNavigate}
            />
          ))}
          {chats.length === 0 ? (
            <EmptyRow>
              <T>No chats outside a project.</T>
            </EmptyRow>
          ) : null}
        </SidebarMenu>
      </SidebarGroup>
    </>
  );
}

function ProjectView(props: {
  readonly target: PlanaSidebarTarget;
  readonly caseKey: string;
  readonly title: string;
  readonly project: ProjectCase | undefined;
  readonly onNavigate: () => void;
}) {
  const { target, project } = props;
  const { environmentId, app } = target;
  const gt = useGT();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const listsLinkedThreads =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueLinkedThreads === true;
  const key = project === undefined ? null : caseIssueKey(app.id, project);
  const linked = useEnvironmentQuery(
    key !== null && listsLinkedThreads
      ? issueEnvironment.linkedThreads({ environmentId, input: key })
      : null,
  ).data;
  const shells = useQuietThreadShells();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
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
  const files = useAppItems(
    target,
    `${app.id}.files.list`,
    { caseKey: props.caseKey },
    decodeProjectFiles,
  );
  const properties = project?.properties ?? [];

  // Signed on every click: a URL from `files.list` expires after 15 minutes.
  const openFile = (file: ProjectFileRow) => {
    // Web pre-opens a blank tab during the click so popup blockers allow navigation after await;
    // Electron denies blank popups and forwards only real https URLs to the system browser.
    const tab = typeof window.desktopBridge === "undefined" ? window.open("", "_blank") : null;
    if (tab !== null) tab.opener = null;
    void presignProjectFile(appAtomRegistry, {
      environmentId,
      pageTool: app.showCaseTool,
      name: `${app.id}.files.presign`,
      key: file.key,
    }).then((url) => {
      const safe = safeHttpsUrl(url);
      if (safe === undefined) {
        tab?.close();
        return;
      }
      if (tab !== null) tab.location.href = safe;
      else window.open(safe, "_blank", "noopener,noreferrer");
    });
  };

  const startChat = async () => {
    if (project === undefined || key === null) return;
    props.onNavigate();
    const started = await handleNewThread(target.projectRef);
    if (started === null) return;
    const caseArgs = { key: project.key };
    caseLinks.request(appAtomRegistry, {
      threadRef: scopeThreadRef(environmentId, started.threadId),
      projectId: target.projectRef.projectId,
      key,
      url:
        project.url ??
        new URL(
          router.buildLocation({
            to: "/$environmentId/pages/$pageTool",
            params: { environmentId, pageTool: app.showCaseTool },
            search: { args: caseArgs },
          }).href,
          window.location.origin,
        ).href,
      displayKey: caseDisplayKey(project),
      title: project.title,
    });
  };

  return (
    <>
      <SidebarGroup>
        <SidebarMenu>
          <ActionRow
            icon={<ArrowLeftIcon className="size-4" />}
            label={gt`All projects`}
            onClick={() => appAtomRegistry.set(planaSidebarView(environmentId, app.id), ROOT_VIEW)}
          />
        </SidebarMenu>
        <div className="flex flex-col items-start gap-1 px-2 pt-1.5 pb-2">
          <span className="font-semibold text-sm leading-tight">
            {project?.title ?? props.title}
          </span>
          <span className="text-muted-foreground text-xs">
            {gt`${plural(
              { count: properties.length },
              {
                one: part`Project · ${{ count: properties.length }} property`,
                other: part`Project · ${{ count: properties.length }} properties`,
              },
            )}`}
          </span>
          {project === undefined ? null : (
            <Badge size="sm" variant={project.state.category === "open" ? "info" : "secondary"}>
              {project.state.name}
            </Badge>
          )}
        </div>
        <SidebarMenu>
          <PageRow
            environmentId={environmentId}
            pageTool={app.showCaseTool}
            args={{ key: props.caseKey }}
            icon={<LayoutDashboardIcon className="size-4" />}
            label={gt`Overview`}
            onClick={props.onNavigate}
          />
        </SidebarMenu>
      </SidebarGroup>
      <SidebarGroup>
        <SectionLabel>
          <T>Chats</T>
        </SectionLabel>
        <SidebarMenu>
          {chats.map((chat) => (
            <ChatRow
              key={chat.id}
              environmentId={environmentId}
              threadId={chat.id}
              title={chat.title}
              onNavigate={props.onNavigate}
            />
          ))}
          <ActionRow
            icon={<PlusIcon className="size-4" />}
            label={gt`New chat`}
            disabled={!canOperate || project === undefined}
            onClick={() => void startChat()}
          />
        </SidebarMenu>
      </SidebarGroup>
      <SidebarGroup>
        <SectionLabel>
          <T>Properties</T>
        </SectionLabel>
        <SidebarMenu>
          {properties.map((property) => (
            <PageRow
              key={property.id}
              environmentId={environmentId}
              pageTool={app.showPropertyTool}
              args={{ id: property.id }}
              icon={<Building2Icon className="size-4" />}
              label={property.title}
              onClick={props.onNavigate}
            />
          ))}
          {properties.length === 0 ? (
            <EmptyRow>
              <T>No linked properties.</T>
            </EmptyRow>
          ) : null}
        </SidebarMenu>
      </SidebarGroup>
      {files.items.length === 0 ? null : (
        <SidebarGroup>
          <SectionLabel>
            <T>Files</T>
          </SectionLabel>
          <SidebarMenu>
            {files.items.map((file) => (
              <SidebarMenuItem key={file.key}>
                <SidebarMenuButton size="sm" title={file.name} onClick={() => openFile(file)}>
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
          </SidebarMenu>
        </SidebarGroup>
      )}
      <AppsSection target={target} onNavigate={props.onNavigate} />
    </>
  );
}

/** A project gone from the open list, closed or past its limit, read on its own. */
function ClosedProjectView(props: {
  readonly target: PlanaSidebarTarget;
  readonly caseKey: string;
  readonly title: string;
  readonly onNavigate: () => void;
}) {
  const found = useAppItems(
    props.target,
    `${props.target.app.id}.cases.get`,
    { key: props.caseKey },
    decodeProjectCase,
  );
  return (
    <ProjectView
      target={props.target}
      caseKey={props.caseKey}
      title={props.title}
      project={found.items[0]}
      onNavigate={props.onNavigate}
    />
  );
}

/** Projects and properties from the customer's property app, in place of T3's thread list. */
export function PlanaProjectSidebar(props: {
  readonly target: PlanaSidebarTarget;
  readonly onNavigate: () => void;
}): ReactNode {
  const { target } = props;
  useAtomValue(mcpAppPages.pagesChangedListener(target.environmentId));
  useAtomValue(caseLinks.watcher);
  const view = useAtomValue(planaSidebarView(target.environmentId, target.app.id));
  const cases = useAppItems(
    target,
    `${target.app.id}.cases.list`,
    { state: "open", limit: 200 },
    decodeProjectCases,
  );
  if (view._tag === "project") {
    const open = cases.items.find((project) => project.key === view.caseKey);
    return open === undefined && !cases.loading ? (
      <ClosedProjectView
        target={target}
        caseKey={view.caseKey}
        title={view.title}
        onNavigate={props.onNavigate}
      />
    ) : (
      <ProjectView
        target={target}
        caseKey={view.caseKey}
        title={view.title}
        project={open}
        onNavigate={props.onNavigate}
      />
    );
  }
  return (
    <RootView
      target={target}
      cases={cases.items}
      casesLoading={cases.loading}
      onNavigate={props.onNavigate}
    />
  );
}
