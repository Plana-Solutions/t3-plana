import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { McpAppHostRefusal } from "@t3tools/client-runtime/mcp-apps";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  McpAppContextObject,
  type EnvironmentId,
  type McpAppPagesState,
  type McpAppResourceContextRecord,
} from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { pageAppId } from "@t3tools/shared/mcpApp";
import { useNavigate, useRouter } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { MessageSquareIcon, RefreshCwIcon } from "lucide-react";
import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import {
  McpAppFrameView,
  type McpAppFrameHandlers,
  type McpAppToolCall,
} from "../components/chat/McpAppFrame";
import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { SidebarInset } from "../components/ui/sidebar";
import { Spinner } from "../components/ui/spinner";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { useComposerDraftStore } from "../composerDraftStore";
import { isElectron } from "../env";
import { cn, randomUUID } from "../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";
import { useScratchProject } from "../hooks/useScratchProject";
import { useStableCallback } from "../hooks/useStableCallback";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useOpenProject } from "../plana/PlanaProjectSidebar";
import { MunicipalCaseDialog } from "../plana/MunicipalCaseDialog";
import { FolderImport } from "../plana/FolderImport";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { resolvePolicyApiUrl } from "../plana/policyApiUrl";
import {
  enterPlanaPage,
  casePageIdentity,
  caseResultForPage,
  projectCaseRead,
  projectFilesRead,
  projectPageFile,
} from "../plana/projectSidebarState";
import { STARTING_LOOK } from "../plana/startingLook";
import { useManagedPolicy } from "../state/managedPolicy";
import { isManagedExecutor, isOrdinaryPropertyAction } from "../plana/pageConfirmation";
import { usePropertyPageActions } from "../plana/usePropertyPageActions";
import { ProjectPageFilePanel } from "../plana/ProjectPageFilePanel";
import { ProjectPropertyAction } from "../plana/ProjectPropertyAction";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import {
  deskProjectsFor,
  projectChatTarget,
  resolveProjectChatLink,
  beginProjectNavigation,
  startProjectChat,
} from "../plana/projectChat";
import {
  decodeProjectCase,
  findProjectApp,
  findPropertyApp,
  type ProjectCase,
  type PropertyApp,
} from "../plana/projectSidebar.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProjects, useVisibleThreadShells } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import {
  createPageVisitTracker,
  frameKey,
  keepAliveKeys,
  nextFramePool,
  poolKey,
  type PooledPageFrame,
} from "./framePool";
import { formatAppPageHeading, formatAppPageTitle } from "./pageLabels";
import { resolveMcpAppPageLink } from "./pageLinks";
import { MCP_APP_HOST_CONTROLS_CSS } from "./hostControls";
import { PLANA_FONT_CSS, PLANA_LAYOUT_CSS, PLANA_PAGE_CSS } from "~/plana/mcpPageStyles";
import { mcpAppPages, mcpAppPagesConnectionKey } from "./state";

const NO_ARGUMENTS = {};
const NO_HIDDEN_APPS: ReadonlyArray<string> = [];
const MODEL_CONTEXT_MAX_BYTES = 16 * 1024;
const hostCss = { controls: MCP_APP_HOST_CONTROLS_CSS, fonts: PLANA_FONT_CSS };
const caseHostCss = { ...hostCss, controls: MCP_APP_HOST_CONTROLS_CSS + "\n" + PLANA_LAYOUT_CSS };

const isContext = Schema.is(McpAppContextObject);
const hasPageTarget = Schema.is(
  Schema.Struct({
    "plana/page": Schema.Struct({
      tool: Schema.String,
      arguments: McpAppContextObject,
      inlineChat: Schema.optionalKey(Schema.Boolean),
    }),
  }),
);

type PageMessageTarget =
  | { readonly _tag: "project"; readonly project: EnvironmentProject }
  | { readonly _tag: "scratch" };

interface PageMessageRequest {
  readonly text: string;
  readonly answer: (target: PageMessageTarget | null) => void;
}

function pageMessagePrompt(text: string, appId: string, context: string | null) {
  if (context === null) return text;
  const fence = "`".repeat(Math.max(3, ...(context.match(/`+/g) ?? []).map((r) => r.length + 1)));
  return `${text}\n\n${fence}${appId}\n${context}\n${fence}`;
}

function findPage(state: McpAppPagesState | null, pageTool: string) {
  if (state?._tag !== "ready") return undefined;
  for (const app of state.apps) {
    const page = app.pages.find((c) => c.pageTool === pageTool);
    if (page) return { app, page };
  }
  return undefined;
}

function PageMessageDialog({
  environmentId,
  appTitle,
  request,
}: {
  readonly environmentId: EnvironmentId;
  readonly appTitle: string;
  readonly request: PageMessageRequest;
}) {
  const gt = useGT();
  const projects = sortScopedProjectsForSidebar(
    useProjects().filter((p) => p.environmentId === environmentId && p.archivedAt == null),
    useVisibleThreadShells(),
    "updated_at",
  );
  const { scratchWorkspaceRootFor } = useScratchProject();
  const offersScratch = projects.length === 0 && scratchWorkspaceRootFor(environmentId) !== null;
  const keyOf = (p: EnvironmentProject) => scopedProjectKey(scopeProjectRef(p.environmentId, p.id));
  const [picked, setPicked] = useState<string | null>(null);
  const selected = projects.find((p) => keyOf(p) === picked) ?? projects[0];
  const value = selected ? keyOf(selected) : offersScratch ? "scratch" : null;
  const answer = (target: PageMessageTarget | null) => {
    setPicked(null);
    request.answer(target);
  };
  return (
    <AlertDialog open onOpenChange={(open) => !open && answer(null)}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Start a thread from ${{ app: appTitle }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="line-clamp-6 whitespace-pre-line">{request.text}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="px-6">
          {value === null ? (
            <p className="text-muted-foreground text-sm">
              <T>This environment has no project to start the thread in.</T>
            </p>
          ) : (
            <Select value={value} onValueChange={setPicked}>
              <SelectTrigger aria-label={gt`Project`} className="w-full">
                <SelectValue>{selected?.title ?? gt`Scratch project`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {offersScratch ? (
                  <SelectItem value="scratch">{gt`Scratch project`}</SelectItem>
                ) : (
                  projects.map((p) => (
                    <SelectItem key={keyOf(p)} value={keyOf(p)}>
                      {p.title}
                    </SelectItem>
                  ))
                )}
              </SelectPopup>
            </Select>
          )}
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            disabled={value === null}
            onClick={() =>
              answer(selected ? { _tag: "project", project: selected } : { _tag: "scratch" })
            }
          >
            <T>Start thread</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function McpAppPageFrame({
  entry,
  inline = false,
  actions,
  active,
  managedPropertyAppId,
  intakePage,
  openBoardCase,
  propertyAppId,
  state,
  hidden,
}: {
  readonly entry: Omit<PooledPageFrame, "lastUsed">;
  readonly inline?: boolean;
  readonly actions: HTMLDivElement | null;
  readonly active: boolean;
  readonly managedPropertyAppId: string | null | undefined;
  readonly openBoardCase?: ((project: ProjectCase) => Promise<void>) | undefined;
  readonly intakePage?: string | undefined;
  readonly propertyAppId: string | undefined;
  readonly state: McpAppPagesState | null;
  readonly hidden: ReadonlyArray<string>;
}) {
  const { environmentId, pageTool, rowId, toolCall } = entry;
  const appId = pageAppId(pageTool);
  const found = findPage(state, pageTool);
  const navigate = useNavigate();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject, startUnlinkedThread } = useScratchProject();
  const [selection, setSelection] = useState<{
    readonly record: McpAppResourceContextRecord;
    readonly inlineChat: boolean;
    readonly rowId: string | null;
    readonly toolCall: McpAppToolCall | undefined;
  } | null>(null);
  const heldContext = useRef<{
    readonly rowId: string | null;
    readonly toolCall: McpAppToolCall | undefined;
    readonly text: string | null;
  } | null>(null);
  const [messageRequest, setMessageRequest] = useState<PageMessageRequest | null>(null);
  const pendingAnswerRef = useRef<((target: PageMessageTarget | null) => void) | null>(null);
  const [intakeFolder, setIntakeFolder] = useState<string | null>(null);
  const canCreateCase = intakePage === pageTool && entry.document.server === "executor";
  if (intakeFolder && (!active || !canCreateCase)) setIntakeFolder(null);
  const readScope = useStableCallback(() => ({ active, rowId, toolCall }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes any portaled message dialog when a pooled page moves to the background or unmounts
  useEffect(() => {
    if (!active) pendingAnswerRef.current?.(null);
    return () => {
      pendingAnswerRef.current?.(null);
    };
  }, [active]);

  const projectFiles =
    entry.document.server === "executor" &&
    appId === propertyAppId &&
    (pageTool === `${appId}.show_case` || pageTool === `${appId}.show_files`);
  // A row switch can briefly lose the catalog while the same document remains pooled.
  // Keep the frame's capabilities only for that gap. Policy revocation still clears them.
  const [lastManaged, setLastManaged] = useState(false);
  const managed =
    managedPropertyAppId === null
      ? lastManaged
      : appId === managedPropertyAppId && entry.document.server === "executor";
  if (managed !== lastManaged) setLastManaged(managed);
  const actionsForProperty = usePropertyPageActions({
    environmentId,
    appId,
    pageTool,
    active: active && managed,
    data: toolCall.result?.structuredContent,
  });
  const beginPageNavigation = () => {
    const navigationCurrent = beginProjectNavigation(router, environmentId, propertyAppId ?? appId);
    return () => {
      const scope = readScope();
      return (
        navigationCurrent() && scope.active && scope.toolCall === toolCall && scope.rowId === rowId
      );
    };
  };
  const handlers: McpAppFrameHandlers = {
    skipToolConfirmation: (name, args) =>
      active &&
      entry.document.server === "executor" &&
      appId === managedPropertyAppId &&
      isOrdinaryPropertyAction(appId, name, args),
    experimentalCapabilities: {
      ...(canCreateCase && { "plana/new-case": {} }),
      ...(openBoardCase && { "plana/open-case": {} }),
      "plana/chat-about": {},
      ...(managed && actionsForProperty.canCreate ? { "plana/create-result": {} } : {}),
      ...(projectFiles ? { "plana/project-file-preview": {} } : {}),
    },
    sendMessage: async (text, stillCurrent) => {
      if (pendingAnswerRef.current) {
        throw new McpAppHostRefusal({ message: "Another message is waiting for approval." });
      }
      const target = await new Promise<PageMessageTarget | null>((resolve) => {
        const answer = (picked: PageMessageTarget | null) => {
          if (pendingAnswerRef.current !== answer) return;
          pendingAnswerRef.current = null;
          setMessageRequest(null);
          resolve(picked);
        };
        pendingAnswerRef.current = answer;
        setMessageRequest({ text, answer });
      });
      if (!target) throw new McpAppHostRefusal({ message: "Declined by the user." });
      stillCurrent();
      const scope = readScope();
      if (!scope.active) throw new McpAppHostRefusal({ message: "The app is in the background." });
      const isCurrent = beginPageNavigation();
      const project =
        target._tag === "scratch"
          ? await openScratchProject(environmentId, undefined, isCurrent)
          : target.project;
      if (!isCurrent()) throw new McpAppHostRefusal({ message: "The app is in the background." });
      if (!project) {
        throw new McpAppHostRefusal({ message: "The scratch project could not be opened." });
      }
      const context =
        heldContext.current?.rowId === scope.rowId &&
        heldContext.current.toolCall === scope.toolCall
          ? heldContext.current.text
          : null;
      await startUnlinkedThread(scopeProjectRef(project.environmentId, project.id), {
        prompt: pageMessagePrompt(text, appId, context),
      });
    },
    updateModelContext: async (context) => {
      const texts = (context.content ?? []).map((block) => {
        const { type, text } = (block ?? {}) as { type?: unknown; text?: unknown };
        if (type !== "text" || typeof text !== "string") {
          throw new McpAppHostRefusal({ message: "Only text model context is supported." });
        }
        return text;
      });
      if (context.structuredContent !== undefined) {
        texts.push(JSON.stringify(context.structuredContent));
      }
      const text = texts.join("\n");
      if (new TextEncoder().encode(text).byteLength > MODEL_CONTEXT_MAX_BYTES) {
        throw new McpAppHostRefusal({ message: "Model context is too large." });
      }
      const scope = readScope();
      const modelContext = context.structuredContent;
      const target = hasPageTarget(context._meta) ? context._meta["plana/page"] : undefined;
      const page = target?.tool ?? pageTool;
      const args = target?.arguments ?? scope.toolCall?.arguments ?? {};
      const allowed =
        page === pageTool ||
        (state?._tag === "ready" &&
          state.apps.some((app) => app.id === appId && app.pages.some((p) => p.pageTool === page)));
      setSelection(
        allowed &&
          isContext(args) &&
          isContext(modelContext) &&
          typeof modelContext.name === "string" &&
          modelContext.name.trim()
          ? {
              rowId: scope.rowId,
              toolCall: scope.toolCall,
              inlineChat: target?.inlineChat === true,
              record: mcpAppResourceContextRecord(
                { environmentId, appId, pageTool: page, arguments: args, modelContext },
                modelContext.name,
              ),
            }
          : null,
      );
      heldContext.current = text ? { rowId: scope.rowId, toolCall: scope.toolCall, text } : null;
    },
    sharedRead: (name, args) => {
      const project = toolCall?.arguments;
      if (!isContext(project) || project.desk !== args.desk || project.key !== args.caseKey)
        return undefined;
      const read = projectFilesRead(environmentId, pageTool, name, args);
      if (!read) return undefined;
      // Daytona writes directly to R2 without an app event. Only join an in-flight listing.
      if (!appAtomRegistry.get(read).waiting) appAtomRegistry.refresh(read);
      return Effect.runPromise(
        AtomRegistry.getResult(appAtomRegistry, read, { suspendOnWaiting: true }),
      );
    },
    afterChange: (name, result, samePage) => {
      const opened =
        managed &&
        !result.isError &&
        actionsForProperty.afterChange(name, result.structuredContent, samePage);
      // The project header shares its data with the case frame, even without a webhook.
      const refreshActive =
        (managed && pageTool === appId + ".show_property" && !actionsForProperty.property) ||
        !!caseResultForPage(environmentId, pageTool, toolCall?.arguments);
      mcpAppPages.applyPagesChanged(
        appAtomRegistry,
        environmentId,
        { app: appId },
        refreshActive && !opened,
      );
    },
    openAppLink: async (url) => {
      if (url === "ui://plana/chat-about" && selected) {
        if (!(await chatAboutSelection()))
          throw new McpAppHostRefusal({ message: "Could not start chat." });
        return;
      }
      const isCurrent = beginPageNavigation();
      const assertActive = () => {
        if (!isCurrent()) {
          throw new McpAppHostRefusal({ message: "The app is in the background." });
        }
      };
      if (url === "ui://plana/new-case" && canCreateCase && active) {
        setIntakeFolder((previous) => previous ?? "Projects/" + randomUUID());
        return;
      }
      if (actionsForProperty.openUpload(url)) return;
      let target = resolveMcpAppPageLink(state, url, pageTool, hidden);
      if (target && "rowApps" in target) {
        const nextState = await Effect.runPromise(
          AtomRegistry.getResult(
            appAtomRegistry,
            mcpAppPages.pages({ environmentId, input: { rowApps: target.rowApps } }),
            { suspendOnWaiting: true },
          ).pipe(Effect.orElseSucceed(() => null)),
        );
        assertActive();
        target = resolveMcpAppPageLink(nextState, url, pageTool, hidden);
      }
      if (!target || "rowApps" in target) {
        throw new McpAppHostRefusal({ message: "That page is not available." });
      }
      if (
        entry.document.server === "executor" &&
        openBoardCase &&
        found &&
        target.pageTool === appId + ".show_case" &&
        target.args?.desk &&
        target.args.key &&
        Object.keys(target.args).length === 2
      ) {
        const { desk, key } = target.args;
        const result = await Effect.runPromise(
          AtomRegistry.getResult(
            appAtomRegistry,
            projectCaseRead(environmentId, { id: appId, showCaseTool: target.pageTool }, desk, key),
            { suspendOnWaiting: true },
          ).pipe(Effect.orElseSucceed(() => null)),
        );
        assertActive();
        const project = decodeProjectCase(result?.structuredContent).find(
          (item) => item.key === key && item.desk === desk && !item.deletedAt,
        );
        if (!project) throw new McpAppHostRefusal({ message: "That case is not available." });
        await openBoardCase(project);
        return;
      }
      const source = toolCall?.arguments;
      if (target.pageTool === `${appId}.show_case` && target.args && "fileKey" in target.args) {
        const { desk, key, fileKey, fileName } = target.args;
        if (
          !projectFiles ||
          !active ||
          !isContext(source) ||
          !desk ||
          !key ||
          !fileKey ||
          !fileName ||
          source.desk !== desk ||
          (pageTool === target.pageTool ? source.key : source.caseKey) !== key
        ) {
          throw new McpAppHostRefusal({ message: "That project file is not available." });
        }
        appAtomRegistry.set(projectPageFile, {
          environmentId,
          appId,
          desk,
          caseKey: key,
          key: fileKey,
          name: fileName,
        });
        return;
      }
      if (
        found &&
        appId === propertyAppId &&
        target.pageTool === `${appId}.show_case` &&
        target.args?.desk &&
        target.args.key &&
        Object.keys(target.args).length === 2 &&
        !(
          pageTool === target.pageTool &&
          isContext(source) &&
          source.desk === target.args.desk &&
          source.key === target.args.key
        )
      ) {
        const app = findPropertyApp([found.app]);
        const { desk, key } = target.args;
        const chat = app && (await resolveProjectChatLink(environmentId, app, desk, key));
        assertActive();
        if (chat) {
          const started = await startProjectChat(chat, {
            router,
            handleNewThread,
            openScratchProject,
            isCurrent,
          });
          if (started) return;
          assertActive();
        }
      }
      await navigate({
        to: "/$environmentId/pages/$pageTool",
        params: { environmentId, pageTool: target.pageTool },
        search:
          target.rowId !== null ? { row: target.rowId } : target.args ? { args: target.args } : {},
      });
    },
  };

  const selected =
    active && selection?.rowId === rowId && selection.toolCall === toolCall
      ? selection.record
      : null;

  const chatAboutSelection = async () => {
    if (!selected) return;
    const isCurrent = beginPageNavigation();
    const project = await openScratchProject(environmentId, undefined, isCurrent);
    if (!project || !isCurrent()) return;
    const started = await startUnlinkedThread(scopeProjectRef(project.environmentId, project.id));
    if (started) {
      useComposerDraftStore.getState().addEnvironmentContexts(started.draftId, [selected]);
      return true;
    }
  };

  return (
    <>
      {actions && selected && !selection?.inlineChat
        ? createPortal(
            <ChatAboutButton name={selected.label} onClick={() => void chatAboutSelection()} />,
            actions,
          )
        : null}
      {actionsForProperty.dialog}
      {active && canCreateCase && intakeFolder && (
        <MunicipalCaseDialog
          environmentId={environmentId}
          app={appId}
          pageTool={pageTool}
          folder={intakeFolder}
          close={() => setIntakeFolder(null)}
        />
      )}
      <McpAppFrameView
        fitContent={inline}
        key={
          managed && actionsForProperty.canCreate
            ? "create-result"
            : canCreateCase
              ? "intake"
              : openBoardCase
                ? "board"
                : "default"
        }
        environmentId={environmentId}
        target={{ pageTool }}
        app={entry.document}
        initialDocumentId={entry.documentId}
        initialDocumentAsset={entry.documentAsset}
        toolCall={toolCall}
        active={active}
        handlers={handlers}
        hostCss={
          entry.document.server === "executor" &&
          !managedPropertyAppId &&
          intakePage === appId + ".overview"
            ? caseHostCss
            : hostCss
        }
        documentCss={
          entry.document.server !== "executor" || state?._tag !== "ready"
            ? undefined
            : appId === propertyAppId
              ? PLANA_PAGE_CSS
              : ""
        }
      />
      {!active || !messageRequest ? null : (
        <PageMessageDialog
          environmentId={environmentId}
          appTitle={formatAppPageTitle(found?.page.title, appId)}
          request={messageRequest}
        />
      )}
    </>
  );
}

function ChatAboutButton({
  name,
  onClick,
  disabled,
}: {
  name: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  const gt = useGT();
  return (
    <Button
      type="button"
      className="min-w-0 max-w-64"
      size="xs"
      variant="outline"
      disabled={disabled}
      onClick={onClick}
    >
      <MessageSquareIcon className="size-3.5" />
      <span className="truncate">{gt`Chat about ${{ name }}`}</span>
    </Button>
  );
}

function ProjectChatAction({
  environmentId,
  app,
  project,
}: {
  environmentId: EnvironmentId;
  app: PropertyApp;
  project: ProjectCase;
}) {
  const desks = useAtomValue(deskProjectsFor(environmentId));
  const chat = projectChatTarget(environmentId, app, project, desks);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  return (
    <ChatAboutButton
      name={project.title}
      disabled={!chat}
      onClick={() => {
        if (!chat) return;
        void startProjectChat(chat, { router, handleNewThread, openScratchProject });
      }}
    />
  );
}

export function McpAppPageView({
  environmentId,
  pageTool,
  rowId,
  args,
  background = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly args?: Readonly<Record<string, unknown>> | null;
  readonly background?: boolean;
}): ReactNode {
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const gt = useGT();
  useAtomValue(mcpAppPages.pagesChangedListener(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const hosted =
    STARTING_LOOK !== null && (settings === null || settings.mcpAppPages.server === "executor");
  const pagesQuery = useEnvironmentQuery(
    mcpAppPages.pages({
      environmentId,
      input: hosted ? { rowApps: rowId === null ? [] : [pageAppId(pageTool)] } : {},
    }),
  );
  const state = pagesQuery.data;
  const policy = useManagedPolicy(environmentId);
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
  const managedExecutor = hosted && canOperate && isManagedExecutor(settings, policy);
  const managedApp =
    managedExecutor && state?._tag === "ready" && state.server === "executor"
      ? findProjectApp(state.apps.filter((entry) => !hidden.includes(entry.id)))
      : undefined;
  const deskProjects = useAtomValue(deskProjectsFor(environmentId));
  const openBoardCase = useOpenProject(
    { environmentId, app: managedApp, deskProjects },
    canOperate,
  );
  const managedPropertyAppId =
    managedExecutor && (state === null || state._tag === "unreachable")
      ? null
      : managedApp?.showPropertyTool
        ? managedApp.id
        : undefined;
  const intakePage =
    !managedPropertyAppId && isPlanaAuthConfigured() && resolvePolicyApiUrl()
      ? (managedApp?.overviewTool ?? undefined)
      : undefined;
  const connection = settings === null ? null : mcpAppPagesConnectionKey(settings);
  const propertyAppId =
    canOperate && state?._tag === "ready" && state.server === "executor"
      ? findPropertyApp(state.apps.filter((entry) => !hidden.includes(entry.id)))?.id
      : undefined;
  const found = findPage(state, pageTool);
  const appHidden = hidden.includes(pageAppId(pageTool));
  const row =
    rowId === null ? null : found?.app.rows.find((c) => c.id === rowId && c.pageTool === pageTool);
  const pool = useAtomValue(mcpAppPages.framePool);
  const targetKey = connection === null ? null : poolKey({ environmentId, connection, pageTool });
  const refreshGeneration = useAtomValue(mcpAppPages.refreshGeneration(targetKey ?? ""));
  const pooled = pool.find((entry) => poolKey(entry) === targetKey);
  const available =
    found !== undefined ||
    ((state === null || state._tag === "unreachable") && pooled !== undefined);
  const target =
    connection === null || appHidden || !available
      ? undefined
      : { environmentId, connection, pageTool, rowId };
  const want = row === undefined && pooled?.rowId !== rowId ? undefined : target;
  const wantKey = want === undefined ? null : targetKey;
  useAtomValue(mcpAppPages.activePageTracker(background ? "" : (wantKey ?? "")));
  const openArguments = row === null ? (args ?? NO_ARGUMENTS) : row?.arguments;
  const sidebarArguments = openArguments ?? (want && pooled?.toolCall.arguments);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish the active MCP page's resolved arguments to the Plana sidebar registry before paint
  useLayoutEffect(() => {
    if (!background && !appHidden) {
      enterPlanaPage(appAtomRegistry, environmentId, pageTool, sidebarArguments);
    }
  }, [background, appHidden, environmentId, pageTool, sidebarArguments]);
  const active = want === undefined ? undefined : pooled;
  const sameRecord =
    active !== undefined &&
    active.rowId === rowId &&
    (openArguments === undefined || Equal.equals(active.toolCall.arguments ?? {}, openArguments));
  const activeMatches = sameRecord && (active.refreshGeneration ?? 0) === refreshGeneration;
  const openResult = useAtomValue(
    !background && want !== undefined && openArguments !== undefined && !activeMatches
      ? mcpAppPages.openedPage({ ...want, arguments: openArguments, refreshGeneration })
      : mcpAppPages.idleOpenResultAtom,
  );
  const outcome = openResult._tag === "Success" ? openResult.value : null;
  const switchingInPlace =
    !background && active !== undefined && !sameRecord && outcome === null && openResult.waiting;
  const displayActive =
    outcome?._tag === "Ready" ? outcome.frame : sameRecord || switchingInPlace ? active : undefined;
  const visiblePool = nextFramePool(
    pool,
    outcome?._tag === "Ready" ? outcome.frame : sameRecord ? active : undefined,
    keepAliveKeys({ environmentId, connection, state, hidden, pool }),
  );
  const failureMessage = outcome?._tag === "Failed" ? outcome.message : null;
  const resolvedActive =
    outcome?._tag === "Ready" ? outcome.frame : sameRecord ? active : undefined;
  const pageResult = resolvedActive?.toolCall.result;
  const identity = casePageIdentity(pageTool, sidebarArguments);
  const caseResult =
    background || appHidden ? null : caseResultForPage(environmentId, pageTool, sidebarArguments);
  const content = pageResult?.structuredContent;
  const data = content && typeof content === "object" && "case" in content ? content.case : content;
  const candidate = caseResult && identity ? decodeProjectCase(data)[0] : undefined;
  const project =
    candidate && candidate.desk === identity?.desk && candidate.key === identity.key
      ? candidate
      : null;
  const currentCase = project ? data : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- projectSidebarState shares the visible frame result with the sidebar, independently of navigation
  useLayoutEffect(() => {
    if (!caseResult || (!pageResult && !failureMessage)) return;
    appAtomRegistry.set(caseResult, { case: currentCase });
    return () => appAtomRegistry.set(caseResult, null);
  }, [caseResult, pageResult, failureMessage, currentCase]);
  const reopen = () => {
    mcpAppPages.reopen(appAtomRegistry, environmentId, wantKey);
  };
  const isFilesPage = hosted && found && findPropertyApp([found.app])?.filesTool === pageTool;
  const heading = formatAppPageHeading({
    pageTitle:
      isFilesPage && isContext(sidebarArguments) && sidebarArguments.caseKey
        ? gt`Files`
        : managedApp && !managedApp.showPropertyTool && pageTool === managedApp.showCaseTool
          ? gt`Overview`
          : found?.page.title,
    pageTool,
    rowTitle: row?.title,
  });
  const shown = displayActive !== undefined && failureMessage === null;
  const displayedProject =
    hosted && canOperate && shown && project && !project.deletedAt ? project : null;
  const projectApp =
    hosted && !appHidden && found && state?._tag === "ready" && state.server === "executor"
      ? findProjectApp([found.app])
      : null;
  const [visit] = useState(createPageVisitTracker);
  const visibleCall =
    !background && hosted && canOperate && resolvedActive !== undefined && failureMessage === null
      ? resolvedActive.toolCall
      : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- report a successful route visit to the server even when the frame was already pooled
  useEffect(() => {
    const input = visit(
      background ? undefined : { environmentId, pageTool, rowId, args },
      visibleCall,
    );
    if (!input) return;
    void runAtomCommand(
      appAtomRegistry,
      mcpAppPages.pageVisited,
      { environmentId, input },
      { reportFailure: false },
    );
  }, [visit, background, environmentId, pageTool, rowId, args, visibleCall]);

  const status = shown ? null : failureMessage !== null ? (
    <>
      <p>
        <T>
          Unable to open <Var>{heading}</Var>: <Var>{failureMessage}</Var>
        </T>
      </p>
      <Button onClick={reopen} size="sm" variant="outline">
        <T>Try again</T>
      </Button>
    </>
  ) : state === null ? (
    pagesQuery.error === null ? (
      <Spinner className="size-5" />
    ) : (
      <p>{pagesQuery.error}</p>
    )
  ) : state._tag === "off" ? (
    <p>
      <T>App pages are off on this environment.</T>
    </p>
  ) : state._tag === "denied" ? (
    <p>
      <T>
        <Var>{state.server}</Var> refused access: <Var>{state.detail}</Var>
      </T>
    </p>
  ) : state._tag === "unreachable" ? (
    <p>
      <T>
        <Var>{state.server}</Var> could not be reached: <Var>{state.detail}</Var>
      </T>
    </p>
  ) : found === undefined ? (
    <p>
      <T>This page is not available.</T>
    </p>
  ) : appHidden ? (
    <p>
      <T>This app is hidden.</T>
    </p>
  ) : row === undefined ? (
    <p>
      <T>This row is not available.</T>
    </p>
  ) : (
    <Spinner className="size-5" />
  );

  return (
    <SidebarInset
      {...(background ? {} : workspaceAreaProps("home", 1, heading))}
      role={background ? undefined : "main"}
      inert={background}
      className={cn(
        "h-dvh min-h-0 flex-row overflow-hidden overscroll-y-none",
        background && "hidden",
      )}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <header
          className={cn(
            "flex h-12 shrink-0 items-center justify-between gap-3 border-border border-b px-4",
            !isElectron && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          )}
        >
          <h1 className="min-w-0 flex-1 truncate font-semibold text-foreground text-sm">
            {heading}
          </h1>
          {!background &&
          isFilesPage &&
          canOperate &&
          shown &&
          found &&
          openArguments &&
          Object.keys(openArguments).length === 0 ? (
            <FolderImport header environmentId={environmentId} app={found.app.id} />
          ) : null}
          {displayedProject?.supportsPropertyLinks && (
            <ProjectPropertyAction
              key={JSON.stringify([
                environmentId,
                pageTool,
                displayedProject.desk,
                displayedProject.key,
              ])}
              appId={pageAppId(pageTool)}
              environmentId={environmentId}
              project={displayedProject}
            />
          )}
          {projectApp?.showCaseTool === pageTool ? (
            displayedProject && (
              <ProjectChatAction
                environmentId={environmentId}
                app={projectApp}
                project={displayedProject}
              />
            )
          ) : hosted && !found && pageTool.endsWith(".show_case") ? null : (
            <div className="flex max-w-[60%] min-w-0 empty:hidden" ref={setActions} />
          )}
          <Button
            aria-label={gt`Reload ${{ page: heading }}`}
            onClick={reopen}
            size="xs"
            type="button"
            variant="ghost"
          >
            <RefreshCwIcon className="size-3.5" />
            <span className="max-sm:hidden">
              <T>Reload</T>
            </span>
          </Button>
        </header>
        {status === null ? null : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground text-sm">
            {status}
          </div>
        )}
        {visiblePool.map((entry) => {
          const visible = !background && shown && poolKey(entry) === wantKey;
          return (
            <div
              key={frameKey(entry)}
              inert={visible && switchingInPlace}
              aria-busy={visible && switchingInPlace ? true : undefined}
              className={cn(
                visible ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden",
                visible && switchingInPlace && "opacity-70 transition-opacity duration-150",
              )}
            >
              <McpAppPageFrame
                actions={
                  visible && canOperate && (activeMatches || outcome?._tag === "Ready")
                    ? actions
                    : null
                }
                entry={entry}
                active={visible && !switchingInPlace}
                managedPropertyAppId={managedPropertyAppId}
                intakePage={intakePage}
                openBoardCase={
                  !managedPropertyAppId && managedApp?.overviewTool === entry.pageTool
                    ? openBoardCase
                    : undefined
                }
                propertyAppId={propertyAppId}
                state={state}
                hidden={hidden}
              />
            </div>
          );
        })}
      </div>
      {!background && propertyAppId && !appHidden ? (
        <ProjectPageFilePanel environmentId={environmentId} appId={propertyAppId} />
      ) : null}
    </SidebarInset>
  );
}
