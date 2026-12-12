import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { McpAppHostRefusal } from "@t3tools/client-runtime/mcp-apps";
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
import { useNavigate } from "@tanstack/react-router";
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
import { useScratchProject } from "../hooks/useScratchProject";
import { useStableCallback } from "../hooks/useStableCallback";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { enterPlanaPage } from "../plana/projectSidebarState";
import { STARTING_LOOK } from "../plana/startingLook";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProjects, useVisibleThreadShells } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { frameKey, keepAliveKeys, nextFramePool, poolKey, type PooledPageFrame } from "./framePool";
import { formatAppPageHeading, formatAppPageTitle } from "./pageLabels";
import { resolveMcpAppPageLink } from "./pageLinks";
import { mcpAppPages, mcpAppPagesConnectionKey } from "./state";

const NO_ARGUMENTS = {};
const NO_HIDDEN_APPS: ReadonlyArray<string> = [];
const MODEL_CONTEXT_MAX_BYTES = 16 * 1024;
const isContext = Schema.is(McpAppContextObject);
const hasPageTarget = Schema.is(
  Schema.Struct({
    "plana/page": Schema.Struct({ tool: Schema.String, arguments: McpAppContextObject }),
  }),
);

const MCP_APP_HOST_CONTROLS_CSS = `
html, body { -webkit-font-smoothing: antialiased; font-size: var(--font-text-sm-size, 13px); line-height: 1.45; }
button[data-variant], input[data-slot="input"], select[data-slot="select"] { font-family: inherit; font-size: var(--font-text-sm-size, 13px); line-height: 1.25; border-radius: var(--border-radius-md, 8px); transition: background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease, transform 100ms ease, opacity 120ms ease; }
button[data-variant] { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 11px; font-weight: 500; cursor: pointer; white-space: nowrap; user-select: none; border: 1px solid transparent; }
button[data-variant]:active:not(:disabled) { transform: scale(0.97); }
button[data-variant]:disabled { opacity: 0.6; pointer-events: none; }
button[data-variant]:focus-visible, input[data-slot="input"]:focus-visible, select[data-slot="select"]:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--color-ring-primary); }
button[data-variant="primary"] { background: var(--color-background-inverse); color: var(--color-text-inverse); border-color: var(--color-background-inverse); box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.16), var(--shadow-sm); }
button[data-variant="primary"]:hover:not(:disabled) { opacity: 0.9; }
button[data-variant="outline"] { background: var(--color-background-primary); color: var(--color-text-primary); border-color: var(--color-border-secondary); box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.08), 0 1px 2px rgb(0 0 0 / 0.05); }
button[data-variant="outline"]:hover:not(:disabled) { background: var(--color-background-secondary); }
button[data-variant="ghost"] { background: transparent; color: var(--color-text-secondary); border-color: transparent; }
button[data-variant="ghost"]:hover:not(:disabled) { background: var(--color-background-tertiary); color: var(--color-text-primary); }
button[data-size="sm"] { height: 28px; padding: 0 9px; font-size: var(--font-text-xs-size, 12px); }
input[data-slot="input"], select[data-slot="select"] { height: 32px; padding: 0 10px; background: var(--color-background-primary); color: var(--color-text-primary); border: 1px solid var(--color-border-secondary); box-shadow: var(--shadow-hairline); outline: none; }
input[data-slot="input"]::placeholder { color: var(--color-text-secondary); }
[data-slot="card"] { background: var(--color-background-secondary); border: 1px solid var(--color-border-primary); border-radius: var(--border-radius-lg, 10px); box-shadow: var(--shadow-hairline); transition: border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease; }
[data-slot="card"][data-selected="true"] { border-color: var(--color-ring-primary); box-shadow: 0 0 0 1px var(--color-ring-primary), var(--shadow-sm); }
[data-slot="tabs"] { display: inline-flex; align-items: center; gap: 2px; padding: 3px; background: var(--color-background-tertiary); border-radius: var(--border-radius-md, 8px); }
[data-slot="tab"] { display: inline-flex; align-items: center; justify-content: center; height: 26px; padding: 0 10px; font-size: var(--font-text-xs-size, 12px); font-weight: 500; color: var(--color-text-secondary); background: transparent; border: 0; border-radius: var(--border-radius-sm, 6px); cursor: pointer; transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease; }
[data-slot="tab"]:hover { color: var(--color-text-primary); }
[data-slot="tab"][data-active="true"] { background: var(--color-background-primary); color: var(--color-text-primary); box-shadow: var(--shadow-sm); }
[data-slot="badge"] { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; font-size: 11px; font-weight: 500; color: var(--color-text-secondary); background: var(--color-background-tertiary); border: 1px solid var(--color-border-primary); border-radius: var(--border-radius-full, 9999px); }
`.trim();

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

function PooledPage({
  entry,
  actions,
  active,
  state,
  hidden,
}: {
  readonly entry: PooledPageFrame;
  readonly actions: HTMLDivElement | null;
  readonly active: boolean;
  readonly state: McpAppPagesState | null;
  readonly hidden: ReadonlyArray<string>;
}) {
  const { environmentId, pageTool, rowId, toolCall } = entry;
  const appId = pageAppId(pageTool);
  const found = findPage(state, pageTool);
  const gt = useGT();
  const navigate = useNavigate();
  const { openScratchProject, startUnlinkedThread } = useScratchProject();
  const [selection, setSelection] = useState<{
    readonly record: McpAppResourceContextRecord;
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
  const readScope = useStableCallback(() => ({ active, rowId, toolCall }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes any portaled message dialog when a pooled page moves to the background or unmounts
  useEffect(() => {
    if (!active) pendingAnswerRef.current?.(null);
    return () => {
      pendingAnswerRef.current?.(null);
    };
  }, [active]);

  const handlers: McpAppFrameHandlers = {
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
      const project =
        target._tag === "scratch" ? await openScratchProject(environmentId) : target.project;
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
              record: mcpAppResourceContextRecord(
                { environmentId, appId, pageTool: page, arguments: args, modelContext },
                modelContext.name,
              ),
            }
          : null,
      );
      heldContext.current = text ? { rowId: scope.rowId, toolCall: scope.toolCall, text } : null;
    },
    afterChange: () => appAtomRegistry.update(mcpAppPages.appChanges(environmentId), (c) => c + 1),
    openAppLink: async (url) => {
      let target = resolveMcpAppPageLink(state, url, pageTool, hidden);
      if (target && "rowApps" in target) {
        const nextState = await Effect.runPromise(
          AtomRegistry.getResult(
            appAtomRegistry,
            mcpAppPages.pages({ environmentId, input: { rowApps: target.rowApps } }),
            { suspendOnWaiting: true },
          ).pipe(Effect.orElseSucceed(() => null)),
        );
        const scope = readScope();
        if (!scope.active || scope.toolCall !== toolCall || scope.rowId !== rowId) {
          throw new McpAppHostRefusal({ message: "The app is in the background." });
        }
        target = resolveMcpAppPageLink(nextState, url, pageTool, hidden);
      }
      if (!target || "rowApps" in target) {
        throw new McpAppHostRefusal({ message: "That page is not available." });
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
    const project = await openScratchProject(environmentId);
    if (!project || !readScope().active) return;
    const started = await startUnlinkedThread(scopeProjectRef(project.environmentId, project.id));
    if (started) {
      useComposerDraftStore.getState().addEnvironmentContexts(started.draftId, [selected]);
    }
  };

  return (
    <>
      {actions && selected
        ? createPortal(
            <Button
              type="button"
              className="min-w-0 max-w-64"
              size="xs"
              variant="outline"
              onClick={() => void chatAboutSelection()}
            >
              <MessageSquareIcon className="size-3.5" />
              <span className="truncate">{gt`Chat about ${{ name: selected.label }}`}</span>
            </Button>,
            actions,
          )
        : null}
      <McpAppFrameView
        environmentId={environmentId}
        target={{ pageTool }}
        app={entry.document}
        toolCall={toolCall}
        active={active}
        handlers={handlers}
        hostControlsCss={MCP_APP_HOST_CONTROLS_CSS}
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

export function McpAppPageView({
  environmentId,
  pageTool,
  rowId,
  args,
}: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly args?: Readonly<Record<string, unknown>> | null;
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
  const connection = settings === null ? null : mcpAppPagesConnectionKey(settings);
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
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
  useAtomValue(mcpAppPages.activePageTracker(wantKey ?? ""));
  const openArguments = row === null ? (args ?? NO_ARGUMENTS) : row?.arguments;
  const sidebarArguments = openArguments ?? (want && pooled?.toolCall.arguments);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish the active MCP page's resolved arguments to the Plana sidebar registry before paint
  useLayoutEffect(() => {
    if (!appHidden) enterPlanaPage(appAtomRegistry, environmentId, pageTool, sidebarArguments);
  }, [appHidden, environmentId, pageTool, sidebarArguments]);
  const active = want === undefined ? undefined : pooled;
  const activeMatches =
    active !== undefined &&
    active.rowId === rowId &&
    (active.refreshGeneration ?? 0) === refreshGeneration &&
    (openArguments === undefined || Equal.equals(active.toolCall.arguments ?? {}, openArguments));
  const openResult = useAtomValue(
    want !== undefined && openArguments !== undefined && !activeMatches
      ? mcpAppPages.openedPage({ ...want, arguments: openArguments, refreshGeneration })
      : mcpAppPages.idleOpenResultAtom,
  );
  const outcome = openResult._tag === "Success" ? openResult.value : null;
  const displayActive = outcome?._tag === "Ready" ? outcome.frame : active;
  const visiblePool = nextFramePool(
    pool,
    displayActive,
    keepAliveKeys({ environmentId, connection, state, hidden, pool }),
  );
  const failureMessage = outcome?._tag === "Failed" ? outcome.message : null;
  const reopen = () => {
    mcpAppPages.reopen(appAtomRegistry, environmentId, wantKey);
  };
  const heading = formatAppPageHeading({
    pageTitle: found?.page.title,
    pageTool,
    rowTitle: row?.title,
  });
  const shown = displayActive !== undefined && failureMessage === null;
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
      {...workspaceAreaProps("home", 1, heading)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-border border-b px-4">
          <h1 className="min-w-0 flex-1 truncate font-semibold text-foreground text-sm">
            {heading}
          </h1>
          <div className="flex min-w-0 empty:hidden" ref={setActions} />
          <Button
            aria-label={gt`Reload ${{ page: heading }}`}
            onClick={reopen}
            size="xs"
            type="button"
            variant="ghost"
          >
            <RefreshCwIcon className="size-3.5" />
            <T>Reload</T>
          </Button>
        </header>
        {status === null ? null : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground text-sm">
            {status}
          </div>
        )}
        {visiblePool.map((entry) => {
          const visible = shown && poolKey(entry) === wantKey;
          return (
            <div
              key={frameKey(entry)}
              className={visible ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
            >
              <PooledPage
                actions={
                  visible && canOperate && (activeMatches || outcome?._tag === "Ready")
                    ? actions
                    : null
                }
                entry={entry}
                active={visible}
                state={state}
                hidden={hidden}
              />
            </div>
          );
        })}
      </div>
    </SidebarInset>
  );
}
