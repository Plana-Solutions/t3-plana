import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, Atom } from "effect/reactivity";

import { type NewThreadHandler, useNewThreadHandler } from "../hooks/useHandleNewThread";
import { type createScratchProjectActions, useScratchProject } from "../hooks/useScratchProject";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession, sessionHasScope } from "../state/session";
import {
  caseDisplayKey,
  caseIssueKey,
  ROOT_VIEW,
  decodeProjectCase,
  type ProjectCase,
  type PropertyApp,
} from "./projectSidebar.logic";
import {
  activeCaseResult,
  planaCatalog,
  planaSidebarView,
  projectCaseRead,
} from "./projectSidebarState";

interface ProjectChat {
  readonly environmentId: EnvironmentId;
  readonly app: PropertyApp;
  readonly project: ProjectCase;
}

type NewChat = ProjectChat | { environmentId: EnvironmentId; project: null };

export const OPEN_PROJECTS = { state: "open", limit: 50 };

export const selectedProject = Atom.family(
  ({ environmentId, app }: { environmentId: EnvironmentId; app: PropertyApp }) =>
    Atom.make((get) => {
      const view = get(planaSidebarView(environmentId, app.id));
      if (view._tag !== "project") return null;
      const { desk, caseKey: key } = view;
      const displayed = get(activeCaseResult({ environmentId, app: app.id, desk, key }));
      if (displayed) return { ...view, project: displayed };
      const result = get(projectCaseRead(environmentId, app, desk, key));
      const data = AsyncResult.getOrElse(result, () => null);
      return { ...view, project: decodeProjectCase(data?.structuredContent, desk, key) };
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
  return projectChatTarget(environmentId, app, selected.project);
});

export function projectChatTarget(
  environmentId: EnvironmentId,
  app: PropertyApp,
  project: ProjectCase | undefined,
): ProjectChat | null {
  return project && !project.deletedAt ? { environmentId, app, project } : null;
}

export async function resolveProjectChatLink(
  environmentId: EnvironmentId,
  app: PropertyApp,
  desk: string,
  key: string,
) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectCaseRead(environmentId, app, desk, key),
    { reportFailure: false },
  );
  if (result._tag === "Failure") return null;
  return projectChatTarget(
    environmentId,
    app,
    decodeProjectCase(result.value?.structuredContent, desk, key),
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

export function useProjectChatActions() {
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  return { router, handleNewThread, openScratchProject };
}

const latestNavigation = new WeakMap<AnyRouter, symbol>();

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
  { environmentId, app, project }: ProjectChat,
  { router, handleNewThread, openScratchProject, onNavigate, isCurrent }: ChatActions,
) {
  if (project.deletedAt) return;
  const current = isCurrent ?? beginProjectNavigation(router, environmentId, app.id);
  const scratch = await openScratchProject(environmentId, undefined, current);
  if (!scratch || !current()) return;
  onNavigate?.();
  return handleNewThread(scopeProjectRef(environmentId, scratch.id), {
    initialIssue: {
      ...caseIssueKey(app.id, project),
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
    },
  });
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
