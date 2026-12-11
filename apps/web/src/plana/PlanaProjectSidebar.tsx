import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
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
  FileIcon,
  FolderIcon,
  LayoutDashboardIcon,
  MessageSquareIcon,
  PlusIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { formatAppPageTitle } from "../mcpAppPages/pageLabels";
import { mcpAppPages } from "../mcpAppPages/state";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../state/entities";
import { issueEnvironment } from "../state/issues";
import { useEnvironmentQuery } from "../state/query";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import {
  caseDisplayKey,
  caseIssueKey,
  decodeProjectCases,
  decodeProjectFiles,
  decodeProperties,
  findPropertyApp,
  looseChats,
  openProjectView,
  projectChats,
  ROOT_VIEW,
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

interface PlanaSidebarTarget {
  readonly environmentId: EnvironmentId;
  readonly app: PropertyApp;
  readonly otherApps: ReadonlyArray<McpAppPagesApp>;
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
  const openArgs = useSearch({ strict: false }).args;
  const isActive =
    matchRoute({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId: props.environmentId, pageTool: props.pageTool },
    }) !== false && JSON.stringify(openArgs ?? {}) === JSON.stringify(props.args ?? {});
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        isActive={isActive}
        render={
          <Link
            to="/$environmentId/pages/$pageTool"
            params={{ environmentId: props.environmentId, pageTool: props.pageTool }}
            search={props.args === undefined ? {} : { args: props.args }}
            onClick={props.onClick}
          />
        }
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
  readonly onClick: () => void;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton size="sm" disabled={props.disabled} onClick={props.onClick}>
        {props.icon}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{props.label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function AppsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly onNavigate: () => void;
}) {
  const pages = props.apps.flatMap((app) => app.pages.filter((page) => page.sidebar));
  if (pages.length === 0) return null;
  return (
    <SidebarGroup>
      <SectionLabel>
        <T>Apps</T>
      </SectionLabel>
      <SidebarMenu>
        {pages.map((page) => (
          <PageRow
            key={page.pageTool}
            environmentId={props.environmentId}
            pageTool={page.pageTool}
            icon={<AppWindowIcon className="size-4" />}
            label={formatAppPageTitle(page.title, page.pageTool)}
            onClick={props.onNavigate}
          />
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
  const chats = looseChats(useQuietThreadShells(), environmentId).slice(0, LOOSE_CHAT_LIMIT);

  const openProject = (project: ProjectCase) => {
    appAtomRegistry.set(planaSidebarView, openProjectView(project));
    props.onNavigate();
    void router.navigate({
      to: "/$environmentId/pages/$pageTool",
      params: { environmentId, pageTool: app.showCaseTool },
      search: { args: { key: project.key } },
    });
  };
  const newProject = () => {
    props.onNavigate();
    void handleNewThread(target.projectRef, { prompt: gt`New project: ` });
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
            <SidebarMenuItem key={project.key}>
              <SidebarMenuButton size="sm" onClick={() => openProject(project)}>
                <FolderIcon className="size-4" />
                <span className="min-w-0 flex-1 truncate">{project.title}</span>
                <span aria-hidden className="shrink-0 text-muted-foreground text-xs">
                  {project.properties?.length ?? 0}
                </span>
                <span className="sr-only">
                  {gt`${plural(
                    { count: project.properties?.length ?? 0 },
                    {
                      one: part`${{ count: project.properties?.length ?? 0 }} property`,
                      other: part`${{ count: project.properties?.length ?? 0 }} properties`,
                    },
                  )}`}
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
          {props.cases.length === 0 && !props.casesLoading ? (
            <EmptyRow>
              <T>No open projects.</T>
            </EmptyRow>
          ) : null}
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
      <AppsSection
        environmentId={environmentId}
        apps={target.otherApps}
        onNavigate={props.onNavigate}
      />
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
  const chats =
    key === null
      ? []
      : projectChats({
          shells,
          environmentId,
          key,
          linked: linked?.threads ?? NO_LINKED_THREADS,
        });
  const files = useAppItems(
    target,
    `${app.id}.files.list`,
    { caseKey: props.caseKey },
    decodeProjectFiles,
  );
  const properties = project?.properties ?? [];

  const openFile = (file: ProjectFileRow) => {
    if (file.presignedUrl !== null) {
      window.open(file.presignedUrl, "_blank", "noopener,noreferrer");
      return;
    }
    // Opened before the await so the popup blocker still sees the click.
    const tab = window.open("", "_blank");
    if (tab === null) return;
    tab.opener = null;
    void presignProjectFile(appAtomRegistry, {
      environmentId,
      pageTool: app.showCaseTool,
      name: `${app.id}.files.presign`,
      key: file.key,
    }).then((url) => {
      if (url === null) tab.close();
      else tab.location.href = url;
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
            onClick={() => appAtomRegistry.set(planaSidebarView, ROOT_VIEW)}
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
      <AppsSection
        environmentId={environmentId}
        apps={target.otherApps}
        onNavigate={props.onNavigate}
      />
    </>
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
  const view = useAtomValue(planaSidebarView);
  const cases = useAppItems(
    target,
    `${target.app.id}.cases.list`,
    { state: "open", limit: 200 },
    decodeProjectCases,
  );
  if (view._tag === "project") {
    return (
      <ProjectView
        target={target}
        caseKey={view.caseKey}
        title={view.title}
        project={cases.items.find((project) => project.key === view.caseKey)}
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
