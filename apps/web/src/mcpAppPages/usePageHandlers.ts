import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { McpAppHostRefusal } from "@t3tools/client-runtime/mcp-apps";
import {
  McpAppContextObject,
  type EnvironmentId,
  type McpAppPagesState,
  type McpAppResourceContextRecord,
} from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AtomRegistry } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import type { McpAppFrameHandlers, McpAppToolCall } from "../components/chat/McpAppFrame";
import { useComposerDraftStore } from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { caseResultForPage, projectFilesRead } from "../plana/projectSidebarState";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useScratchProject } from "../hooks/useScratchProject";
import type { PageMessageTarget } from "./PageMessageDialog";
import { resolveMcpAppPageLink } from "./pageLinks";
import { mcpAppPages } from "./state";

// The server's cap on what a thread app tells the agent.
const MODEL_CONTEXT_MAX_BYTES = 16 * 1024;

const isContext = Schema.is(McpAppContextObject);
const hasPageTarget = Schema.is(
  Schema.Struct({
    "plana/page": Schema.Struct({ tool: Schema.String, arguments: McpAppContextObject }),
  }),
);

export interface PageMessageRequest {
  readonly text: string;
  readonly answer: (target: PageMessageTarget | null) => void;
}

/** The held context as a fenced block the message carries, labelled with the app. */
function pageMessagePrompt(text: string, appId: string, context: string | null) {
  if (context === null) return text;
  const longestRun = Math.max(0, ...(context.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${text}\n\n${fence}${appId}\n${context}\n${fence}`;
}

/**
 * How a page answers its app. A page has no thread: a message starts one in a project the user
 * confirms, carrying the latest model context the app set.
 */
export function usePageHandlers(input: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly appId: string;
  readonly active: boolean;
  readonly rowId: string | null;
  readonly toolCall: McpAppToolCall | undefined;
  readonly state: McpAppPagesState | null;
  readonly hidden: ReadonlyArray<string>;
}) {
  const { environmentId, pageTool, appId } = input;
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
  // Two messages can arrive before a render shows the first one's dialog.
  const messageWaiting = useRef(false);
  const pendingAnswerRef = useRef<((target: PageMessageTarget | null) => void) | null>(null);
  const readScope = useStableCallback(() => ({
    active: input.active,
    rowId: input.rowId,
    toolCall: input.toolCall,
  }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes any portaled message dialog when a pooled page moves to the background
  useEffect(() => {
    if (!input.active) pendingAnswerRef.current?.(null);
  }, [input.active]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves any pending message prompt when the pooled page unmounts
  useEffect(
    () => () => {
      pendingAnswerRef.current?.(null);
    },
    [],
  );

  const chooseTarget = (text: string) =>
    new Promise<PageMessageTarget | null>((resolve) => {
      messageWaiting.current = true;
      const answer = (target: PageMessageTarget | null) => {
        if (pendingAnswerRef.current !== answer) return;
        pendingAnswerRef.current = null;
        messageWaiting.current = false;
        setMessageRequest(null);
        resolve(target);
      };
      pendingAnswerRef.current = answer;
      setMessageRequest({ text, answer });
    });

  const handlers: McpAppFrameHandlers = {
    sendMessage: async (text, stillCurrent) => {
      if (messageWaiting.current) {
        throw new McpAppHostRefusal({ message: "Another message is waiting for approval." });
      }
      const target = await chooseTarget(text);
      if (target === null) throw new McpAppHostRefusal({ message: "Declined by the user." });
      stillCurrent();
      const scope = readScope();
      if (!scope.active) {
        throw new McpAppHostRefusal({ message: "The app is in the background." });
      }
      const project =
        target._tag === "scratch" ? await openScratchProject(environmentId) : target.project;
      if (project === null) {
        throw new McpAppHostRefusal({ message: "The scratch project could not be opened." });
      }
      const context =
        heldContext.current !== null &&
        heldContext.current.rowId === scope.rowId &&
        heldContext.current.toolCall === scope.toolCall
          ? heldContext.current.text
          : null;
      await startUnlinkedThread(scopeProjectRef(project.environmentId, project.id), {
        prompt: pageMessagePrompt(text, appId, context),
      });
    },
    updateModelContext: async (context) => {
      const texts: Array<string> = [];
      for (const block of context.content ?? []) {
        const { type, text } = (block ?? {}) as {
          readonly type?: unknown;
          readonly text?: unknown;
        };
        if (type !== "text" || typeof text !== "string") {
          throw new McpAppHostRefusal({ message: "Only text model context is supported." });
        }
        texts.push(text);
      }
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
      const page = target === undefined ? pageTool : target.tool;
      const args = target?.arguments ?? scope.toolCall?.arguments ?? {};
      const allowed =
        page === pageTool ||
        (input.state?._tag === "ready" &&
          input.state.apps.some(
            (app) => app.id === appId && app.pages.some((item) => item.pageTool === page),
          ));
      if (
        allowed &&
        isContext(args) &&
        isContext(modelContext) &&
        typeof modelContext.name === "string" &&
        modelContext.name.trim()
      ) {
        const record = mcpAppResourceContextRecord(
          {
            environmentId,
            appId,
            pageTool: page,
            arguments: args,
            modelContext,
          },
          modelContext.name,
        );
        setSelection({ rowId: scope.rowId, toolCall: scope.toolCall, record });
      } else {
        setSelection(null);
      }
      heldContext.current =
        text === "" ? null : { rowId: scope.rowId, toolCall: scope.toolCall, text };
    },
    sharedRead: (name, args) => {
      const project = input.toolCall?.arguments;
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
    afterChange: () => {
      // The project header shares its data with the case frame, even without a webhook.
      if (caseResultForPage(environmentId, pageTool, input.toolCall?.arguments)) {
        mcpAppPages.applyPagesChanged(appAtomRegistry, environmentId, { app: appId });
      } else {
        mcpAppPages.invalidateRows(appAtomRegistry, environmentId, appId);
      }
    },
    openAppLink: async (url) => {
      let target = resolveMcpAppPageLink(input.state, url, pageTool, input.hidden);
      if (target && "rowApps" in target) {
        const pages = mcpAppPages.pages({ environmentId, input: { rowApps: target.rowApps } });
        const state = await Effect.runPromise(
          AtomRegistry.getResult(appAtomRegistry, pages, { suspendOnWaiting: true }).pipe(
            Effect.orElseSucceed(() => null),
          ),
        );
        const scope = readScope();
        if (!scope.active || scope.toolCall !== input.toolCall || scope.rowId !== input.rowId) {
          throw new McpAppHostRefusal({ message: "The app is in the background." });
        }
        target = resolveMcpAppPageLink(state, url, pageTool, input.hidden);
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
    input.active &&
    selection !== null &&
    selection.rowId === input.rowId &&
    selection.toolCall === input.toolCall
      ? selection.record
      : null;
  const chatAboutSelection = async () => {
    if (!selected) return;
    const project = await openScratchProject(environmentId);
    if (!project || !readScope().active) return;
    const started = await startUnlinkedThread(scopeProjectRef(environmentId, project.id));
    if (started)
      useComposerDraftStore.getState().addEnvironmentContexts(started.draftId, [selected]);
  };
  return { handlers, messageRequest, selected, chatAboutSelection };
}
