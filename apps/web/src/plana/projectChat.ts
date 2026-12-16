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
import { AsyncResult, Atom } from "effect/reactivity";

import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import type { createScratchProjectActions } from "../hooks/useScratchProject";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { issueTrackerEnvironment } from "../state/issueTrackers";
import { environmentProjects } from "../state/projects";
import { environmentSession, sessionHasScope } from "../state/session";
import {
  caseDisplayKey,
  caseIssueKey,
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
} from "./projectSidebarState";
import { readCachedSidebarTool, writeCachedSidebarTool } from "./sidebarCache";

export const deskProjectsFor = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const connections = AsyncResult.getOrElse(
      get(issueTrackerEnvironment.connections({ environmentId, input: {} })),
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

export const selectedProject = Atom.family(
  ({ environmentId, app }: { environmentId: EnvironmentId; app: PropertyApp }) =>
    Atom.make((get) => {
      const view = get(planaSidebarView(environmentId, app.id));
      if (view._tag !== "project") return null;
      const { desk, caseKey: key } = view;
      const current = get(activeCaseResult(environmentId, app.id, desk, key));
      const matches = (item: ProjectCase) => item.desk === desk && item.key === key;
      const displayed = decodeProjectCase(current?.case).find(matches);
      if (displayed) {
        writeCachedSidebarTool(environmentId, `${app.id}.cases.get`, { desk, key }, current?.case);
      }
      if (displayed?.states || displayed?.deletedAt) return { ...view, project: displayed };
      // Reuse the already-loaded open project list so sidebar sections and linked properties
      // render on frame #1 before show_case / cases.get finishes.
      const listedOpen = AsyncResult.getOrElse(
        get(
          appTool(environmentId, app.showCaseTool, `${app.id}.cases.list`, {
            state: "open",
            limit: 50,
          }),
        ),
        () => null,
      );
      const listed = decodeProjectCases(listedOpen).find(matches);
      const result = AsyncResult.getOrElse(
        get(appTool(environmentId, app.showCaseTool, `${app.id}.cases.get`, { desk, key })),
        () => null,
      );
      if (result !== null) {
        writeCachedSidebarTool(environmentId, `${app.id}.cases.get`, { desk, key }, result);
      }
      const fetched = decodeProjectCase(result).find(matches);
      const cached =
        displayed || fetched
          ? undefined
          : decodeProjectCase(
              readCachedSidebarTool(environmentId, `${app.id}.cases.get`, { desk, key }),
            ).find(matches);
      const base = displayed ?? fetched ?? cached ?? listed;
      const project =
        base && fetched?.states && !base.states ? { ...base, states: fetched.states } : base;
      return { ...view, project };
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
  const { project } = selected;
  const desks = get(planaDeskProjects);
  if (!project || project.deletedAt || !desks) return null;
  const deskProject = desks.get(caseIssueKey(app.id, project).scope);
  if (deskProject === null) return null;
  return { environmentId, app, project, deskProject };
});

type ScratchActions = ReturnType<typeof createScratchProjectActions>;
type ChatActions = {
  readonly router: AnyRouter;
  readonly handleNewThread: NewThreadHandler;
  readonly openScratchProject: ScratchActions["openScratchProject"];
  readonly onNavigate?: () => void;
};

export async function startProjectChat(
  { environmentId, app, project, deskProject }: ProjectChat,
  { router, handleNewThread, openScratchProject, onNavigate }: ChatActions,
) {
  if (project.deletedAt) return;
  let workspace = deskProject;
  if (!workspace) {
    const scratch = await openScratchProject(environmentId);
    if (!scratch) return;
    workspace = scopeProjectRef(environmentId, scratch.id);
  }
  onNavigate?.();
  const started = await handleNewThread(workspace);
  if (!started) return;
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
  actions.onNavigate?.();
  return actions.startScratchThread(target.environmentId);
}
