import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { issueTrackerBindings } from "@t3tools/client-runtime/state/issue-trackers";
import {
  AuthOrchestrationOperateScope,
  EXECUTOR_TRACKER,
  issueTrackerBindingScopes,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { Effect } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import type { createScratchProjectActions } from "../hooks/useScratchProject";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { issueTrackerEnvironment } from "../state/issueTrackers";
import { environmentProjects } from "../state/projects";
import { environmentSession, sessionHasScope } from "../state/session";
import {
  caseDisplayKey,
  caseIssueKey,
  ROOT_VIEW,
  decodeProjectCase,
  decodeProjectCases,
  type ProjectCase,
  type PropertyApp,
} from "./projectSidebar.logic";
import {
  activeCaseResult,
  appTool,
  caseLinks,
  planaCatalog,
  planaSidebarView,
  projectCaseRead,
} from "./projectSidebarState";
import { readCachedSidebarTool, sidebarCacheKey } from "./sidebarCache";

export const deskProjectsFor = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const connections = AsyncResult.getOrElse(
      get(issueTrackerEnvironment.connections({ environmentId, input: { bindingsOnly: true } })),
      () => null,
    );
    if (!connections) return null;
    const projects = get(environmentProjects.projectsAtom);
    const bindings = issueTrackerBindings(connections);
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
    return deskProjects;
  }),
);

export const planaDeskProjects = Atom.make((get) => {
  const catalog = get(planaCatalog);
  return catalog?.app ? get(deskProjectsFor(catalog.environmentId)) : null;
});

interface ProjectChat {
  readonly environmentId: EnvironmentId;
  readonly app: PropertyApp;
  readonly project: ProjectCase;
  readonly deskProject: ScopedProjectRef | undefined;
}

type NewChat = ProjectChat | { environmentId: EnvironmentId; project: null };

export const OPEN_PROJECTS = { state: "open", limit: 50 };

export const selectedProject = Atom.family(
  ({ environmentId, app }: { environmentId: EnvironmentId; app: PropertyApp }) =>
    Atom.make((get) => {
      const view = get(planaSidebarView(environmentId, app.id));
      if (view._tag !== "project") return null;
      const { desk, caseKey: key } = view;
      const current = get(activeCaseResult(environmentId, app.id, desk, key));
      const matches = (item: ProjectCase) => item.desk === desk && item.key === key;
      const displayed = decodeProjectCase(current?.case).find(matches);
      // Key per project so switching between recent projects keeps warm SWR data.
      const cacheKey = sidebarCacheKey(environmentId, `${app.id}.cases.get`, { desk, key });
      if (displayed?.states || displayed?.deletedAt)
        return { ...view, project: displayed, cacheKey, liveCase: current?.case };
      const result = get(
        appTool(environmentId, app.showCaseTool, `${app.id}.cases.get`, { desk, key }),
      );
      const liveCase = AsyncResult.getOrElse(result, () => null);
      const fetched = decodeProjectCase(liveCase).find(matches);
      const loading = AsyncResult.isInitial(result) || result.waiting;
      let base = displayed ?? fetched;
      if (!base && loading) {
        const listResult = get(
          appTool(environmentId, app.showCaseTool, `${app.id}.cases.list`, OPEN_PROJECTS),
        );
        const liveList = AsyncResult.getOrElse(listResult, () => null);
        const listKey = sidebarCacheKey(environmentId, `${app.id}.cases.list`, OPEN_PROJECTS);
        base =
          decodeProjectCases(liveList).find(matches) ??
          decodeProjectCase(readCachedSidebarTool(cacheKey)).find(matches) ??
          decodeProjectCases(readCachedSidebarTool(listKey)).find(matches);
      }
      const project =
        base && fetched?.states && !base.states ? { ...base, states: fetched.states } : base;
      return {
        ...view,
        project,
        cacheKey,
        liveCase: fetched ? liveCase : displayed ? current?.case : undefined,
      };
    }),
);

export const planaNewChat = Atom.make((get): NewChat | null => {
  const catalog = get(planaCatalog);
  if (!catalog) return null;
  const { environmentId, app } = catalog;
  if (
    !sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    )
  )
    return null;
  const selected = app && get(selectedProject({ environmentId, app }));
  if (!app || !selected) return { environmentId, project: null };
  return projectChatTarget(environmentId, app, selected.project, get(planaDeskProjects));
});

export function projectChatTarget(
  environmentId: EnvironmentId,
  app: PropertyApp,
  project: ProjectCase | undefined,
  desks: ReadonlyMap<string, ScopedProjectRef | null> | null,
): ProjectChat | null {
  if (!project || project.deletedAt || !desks) return null;
  const deskProject = desks.get(caseIssueKey(app.id, project).scope);
  return deskProject === null ? null : { environmentId, app, project, deskProject };
}

export async function resolveProjectChatLink(
  environmentId: EnvironmentId,
  app: PropertyApp,
  desk: string,
  key: string,
) {
  const data = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, projectCaseRead(environmentId, app, desk, key), {
      suspendOnWaiting: true,
    }).pipe(
      Effect.zipWith(
        AtomRegistry.getResult(
          appAtomRegistry,
          issueTrackerEnvironment.connections({ environmentId, input: { bindingsOnly: true } }),
          { suspendOnWaiting: true },
        ),
        (result) => result,
        { concurrent: true },
      ),
      Effect.orElseSucceed(() => null),
    ),
  );
  const project = decodeProjectCase(data?.structuredContent).find(
    (item) => item.desk === desk && item.key === key,
  );
  return projectChatTarget(
    environmentId,
    app,
    project,
    appAtomRegistry.get(deskProjectsFor(environmentId)),
  );
}

type ScratchActions = ReturnType<typeof createScratchProjectActions>;
type ChatActions = {
  readonly router: AnyRouter;
  readonly handleNewThread: NewThreadHandler;
  readonly openScratchProject: ScratchActions["openScratchProject"];
  readonly onNavigate?: () => void;
  readonly isCurrent?: () => boolean;
};

const latestNavigation = new WeakMap<AnyRouter, symbol>();
export const startingProjectChat = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("plana:starting-project-chat"),
);

export function captureProjectNavigation(router: AnyRouter) {
  const location = router.state.location;
  const request = latestNavigation.get(router);
  return () => router.state.location === location && latestNavigation.get(router) === request;
}

export function beginProjectNavigation(
  router: AnyRouter,
  environmentId: EnvironmentId,
  appId?: string,
) {
  latestNavigation.set(router, Symbol());
  const current = captureProjectNavigation(router);
  if (!appId) return current;
  const view = planaSidebarView(environmentId, appId);
  const selection = appAtomRegistry.get(view);
  return () => current() && appAtomRegistry.get(view) === selection;
}

export async function startProjectChat(
  { environmentId, app, project, deskProject }: ProjectChat,
  { router, handleNewThread, openScratchProject, onNavigate, isCurrent }: ChatActions,
) {
  if (project.deletedAt) return;
  const current = isCurrent ?? beginProjectNavigation(router, environmentId, app.id);
  let workspace = deskProject;
  if (!workspace) {
    const scratch = await openScratchProject(environmentId, undefined, current);
    if (!scratch || !current()) return;
    workspace = scopeProjectRef(environmentId, scratch.id);
  }
  onNavigate?.();
  const request = latestNavigation.get(router);
  appAtomRegistry.update(startingProjectChat, (n) => n + 1);
  let started: Awaited<ReturnType<NewThreadHandler>>;
  try {
    started = await handleNewThread(workspace);
    // Opening the draft changes the route itself. Only a newer request can supersede its link.
    if (!started || latestNavigation.get(router) !== request) return;
    caseLinks.request(appAtomRegistry, {
      threadRef: scopeThreadRef(environmentId, started.threadId),
      projectId: workspace.projectId,
      key: caseIssueKey(app.id, project),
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
  } finally {
    appAtomRegistry.update(startingProjectChat, (n) => Math.max(0, n - 1));
  }
  return started;
}

export async function startPlanaChat(
  target: NewChat,
  actions: ChatActions & Pick<ScratchActions, "startScratchThread">,
) {
  if (target.project) {
    await startProjectChat(target, actions);
    return;
  }
  const catalog = appAtomRegistry.get(planaCatalog);
  const isCurrent = beginProjectNavigation(
    actions.router,
    target.environmentId,
    catalog?.environmentId === target.environmentId ? catalog.app?.id : undefined,
  );
  actions.onNavigate?.();
  // Reusing the open draft leaves the route unchanged, so usePlanaChat may not reset the sidebar.
  return actions.startScratchThread(target.environmentId, isCurrent, () => {
    if (catalog?.environmentId === target.environmentId && catalog.app) {
      appAtomRegistry.set(planaSidebarView(target.environmentId, catalog.app.id), ROOT_VIEW);
    }
  });
}
