import * as Equal from "effect/Equal";
import {
  isMcpAppPageTarget,
  type EnvironmentId,
  type McpAppTarget,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppCallToolResult,
  type McpAppDisplayMode,
  type McpAppHost,
  type McpAppHostContext,
  type McpAppHostOptions,
} from "@t3tools/client-runtime/mcp-apps";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  clampMcpAppHeight,
  MCP_APP_COLOR_SCHEME_PARAM,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  mcpAppAllowAttribute,
  mcpAppFileName,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import * as Predicate from "effect/Predicate";
import { msg, T, useGT, Var } from "gt-react";
import { Minimize2Icon } from "lucide-react";
import { useEffect, useRef, useState, type FocusEvent, type ToggleEvent } from "react";
import { flushSync } from "react-dom";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { APP_BASE_NAME, APP_VERSION } from "~/branding";
import { isConfirmDialogActive, requestConfirmDialog } from "~/confirmDialog";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "~/components/ui/button";
import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { cn, randomUUID } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { useTurnItemDetail } from "~/state/queries";
import { usePreparedConnection } from "~/state/session";
import { mcpAppEnvironment } from "~/state/mcpApps";
import { useAtomCommand } from "~/state/use-atom-command";
import { observeResize } from "~/lib/observeResize";
import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";

const loadPageMarkdown = () => import("~/plana/renderPageMarkdown");

const commandFailure = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const error = squashAtomCommandFailure(result);
  return new McpAppHostRefusal({
    message:
      error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.",
  });
};

const fullscreenSupported =
  typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
// Exclude activation left by input elsewhere in T3.
const PAGE_ACTIVATION_MS = 5_000;

// Frame input does not bubble here. An app can refocus itself, so focus
// alone cannot exclude activation from input elsewhere in T3.
let lastPageInputAt = Number.NEGATIVE_INFINITY;
if (typeof window !== "undefined") {
  const note = () => {
    lastPageInputAt = performance.now();
  };
  if (navigator.userActivation?.isActive) note();
  for (const type of ["pointerdown", "pointerup", "touchend", "keydown"] as const) {
    window.addEventListener(type, note, true);
  }
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Browsers may start downloading after the click's task; defer revocation.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export interface McpAppToolCall {
  readonly readOnlyTools?: ReadonlyArray<string>;
  readonly tool?: unknown;
  readonly arguments: unknown;
  readonly result: McpAppCallToolResult | undefined;
}

/** What differs between an app in a thread and an app page. */
export interface McpAppFrameHandlers {
  readonly experimentalCapabilities?: McpAppHostOptions["experimentalCapabilities"];
  /**
   * A thread's is sent after the frame's approval. A page's asks the user itself, then calls
   * `stillCurrent`, which throws if the document closed meanwhile.
   */
  readonly sendMessage: ((text: string, stillCurrent: () => void) => Promise<void>) | undefined;
  readonly updateModelContext: McpAppHostOptions["updateModelContext"];
  /** Opens a `ui://` link, reached only from a click in the app. Only pages have one. */
  readonly openAppLink?: (url: string) => Promise<void>;
  /** Runs after a tool that is not read-only succeeds. */
  readonly afterChange?: (name: string, result: McpAppCallToolResult, samePage: boolean) => void;
  readonly skipToolConfirmation?: (name: string, args: Record<string, unknown>) => boolean;
  readonly sharedRead?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<McpAppCallToolResult | null> | undefined;
}

/** Upstream's thread frame: the app item's tool call and the thread's model context. */
export function McpAppFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
  readonly onSendMessage: ((text: string) => Promise<void>) | undefined;
  readonly awaitingUser?: boolean;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const { app } = props;
  const detail = useTurnItemDetail({
    environmentId: props.environmentId,
    threadId: props.threadId,
    itemId: props.itemId,
    revision: props.revision,
  });
  const storedItem = detail.data?.item;
  // Keep tool-call identity stable for the host's delivery effect.
  const toolCall =
    storedItem?.type === "dynamic_tool"
      ? {
          arguments: storedItem.input,
          result: (storedItem.output as { readonly result?: unknown } | undefined)?.result as
            | McpAppCallToolResult
            | undefined,
        }
      : undefined;
  const updateModelContext = useAtomCommand(mcpAppEnvironment.updateModelContext, {
    reportFailure: false,
  });
  const handlers: McpAppFrameHandlers = {
    sendMessage: props.onSendMessage,
    updateModelContext: async (context) => {
      const result = await updateModelContext({
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          itemId: props.itemId,
          ...(context.content === undefined ? {} : { content: context.content }),
          ...(context.structuredContent === undefined
            ? {}
            : { structuredContent: context.structuredContent }),
          conversationThreadId: props.conversationThreadId,
        },
      });
      if (result._tag !== "Success") throw commandFailure(result);
    },
  };
  return (
    <McpAppFrameView
      environmentId={props.environmentId}
      target={{ threadId: props.threadId, itemId: props.itemId }}
      app={app}
      toolCall={toolCall}
      active
      handlers={handlers}
      {...(props.awaitingUser === undefined ? {} : { awaitingUser: props.awaitingUser })}
      {...(props.onFullscreenChange === undefined
        ? {}
        : { onFullscreenChange: props.onFullscreenChange })}
    />
  );
}

/**
 * An MCP app document and its host. A page target fills its container, stays inline, and refuses
 * tool calls while `active` is false (kept mounted in the background).
 */
export function McpAppFrameView(props: {
  readonly environmentId: EnvironmentId;
  readonly target: McpAppTarget;
  readonly app: McpAppReference;
  readonly initialDocumentId?: string | undefined;
  readonly initialDocumentAsset?:
    | {
        readonly relativeUrl: string;
        readonly expiresAt: number;
        readonly mcpAppDocumentProof: string;
      }
    | undefined;
  readonly toolCall: McpAppToolCall | undefined;
  readonly active: boolean;
  readonly handlers: McpAppFrameHandlers;
  readonly hostControlsCss?: string;
  readonly documentCss?: string | undefined;
  readonly fitContent?: boolean;
  readonly awaitingUser?: boolean;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const { app, toolCall } = props;
  const page = isMcpAppPageTarget(props.target);
  const fillPage = page && !props.fitContent;
  const canFullscreen = fullscreenSupported && !page;
  const gt = useGT();
  const theme = useHtmlRenderTheme();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [boxHeight, setBoxHeight] = useState(0);
  const [height, setHeight] = useState(MCP_APP_DEFAULT_HEIGHT);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>("inline");
  const [closed, setClosed] = useState(false);
  const [documentId, setDocumentId] = useState(() => props.initialDocumentId ?? randomUUID());
  // Closing and reopening replaces the box, which re-attaches this.
  const attachBox = (box: HTMLDivElement) => {
    boxRef.current = box;
    if (readLive().props.active || box.clientWidth > 0 || box.clientHeight > 0) {
      setWidth(box.clientWidth);
      if (fillPage) setBoxHeight(box.clientHeight);
    }
    const stopResize = observeResize(box, ([entry]) => {
      if (entry) {
        const nextWidth = Math.round(entry.contentRect.width);
        const nextHeight = Math.round(entry.contentRect.height);
        // CSS-hidden pooled frames measure 0x0; ignore so the app keeps its layout and scroll state.
        if (!readLive().props.active && nextWidth === 0 && nextHeight === 0) return;
        setWidth(nextWidth);
        // A page fills its container, so the app sizes itself to the box.
        if (fillPage) setBoxHeight(nextHeight);
      }
      // Full screen reports the viewport, which can change height alone.
      if (canFullscreen && box.matches(":popover-open")) {
        hostRef.current?.updateHostContext();
      }
    });
    return () => {
      stopResize();
      boxRef.current = null;
    };
  };

  const resource = {
    _tag: "attachment" as const,
    attachmentId: app.attachmentId,
    fileName: mcpAppFileName(app),
    mimeType: "text/html",
    disposition: "inline" as const,
    renderIntent: "mcp-app" as const,
    mcpAppDocumentId: documentId,
  };
  const toolInfo = useAtomCommand(mcpAppEnvironment.toolInfo, { reportFailure: false });
  const lookup = useEnvironmentQuery(
    toolCall?.tool === undefined
      ? mcpAppEnvironment.toolInfoQuery({
          environmentId: props.environmentId,
          input: { ...props.target, name: app.tool },
        })
      : null,
  );
  const toolDefinition = toolCall?.tool ?? lookup.data?.tool;
  // Older servers omit the page tool. Apps can read its namespace just once, during ui/initialize.
  const waitingForPageTool = page && lookup.isPending && lookup.data === null;
  // The frame keeps its first URL: a re-minted one would reload the app.
  const preparedConnection = usePreparedConnection(props.environmentId);
  const [appDocument, setAppDocument] = useState<{ src: string; proof: string } | null>(() => {
    const initial = props.initialDocumentAsset;
    if (
      waitingForPageTool ||
      preparedConnection._tag !== "Some" ||
      documentId !== props.initialDocumentId ||
      !initial ||
      initial.expiresAt <= Date.now() + 5_000
    )
      return null;
    const src = resolveAssetUrl(preparedConnection.value.httpBaseUrl, initial.relativeUrl);
    if (!src) return null;
    const url = new URL(src);
    url.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, theme.appearance);
    return { src: url.toString(), proof: initial.mcpAppDocumentProof };
  });
  const asset = useLongLivedAssetUrl(appDocument === null ? props.environmentId : null, resource);
  if (
    appDocument === null &&
    !waitingForPageTool &&
    asset._tag === "Success" &&
    asset.mcpAppDocumentProof !== undefined
  ) {
    // The app paints before `ui/initialize`, so it reads the initial scheme from its URL.
    const url = new URL(asset.url);
    url.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, theme.appearance);
    setAppDocument({ src: url.toString(), proof: asset.mcpAppDocumentProof });
  }

  const callTool = useAtomCommand(mcpAppEnvironment.callTool, { reportFailure: false });
  const readResource = useAtomCommand(mcpAppEnvironment.readResource, { reportFailure: false });

  // Read live values without rebuilding the host and losing the app session.
  const readLive = useStableCallback(() => ({
    theme,
    width,
    boxHeight,
    props,
    callTool,
    toolInfo,
    readResource,
    displayMode,
    toolDefinition,
  }));
  const documentLinkRef = useRef<ReturnType<typeof attachMcpAppDocumentLink> | null>(null);
  const hostRef = useRef<McpAppHost | null>(null);

  const [stepAsideFor, setStepAsideFor] = useState(props.awaitingUser);
  if (stepAsideFor !== props.awaitingUser) {
    setStepAsideFor(props.awaitingUser);
    if (props.awaitingUser === true) setDisplayMode("inline");
  }
  // The box is in the top layer exactly while its full-screen chrome is
  // mounted, so every way out of full screen (including the step-aside above,
  // decided during render) closes the popover and releases the timeline pin.
  const attachFullscreenChrome = (chrome: HTMLDivElement) => {
    const box = chrome.parentElement;
    if (box === null) return;
    if (!box.matches(":popover-open")) box.showPopover();
    readLive().props.onFullscreenChange?.(true);
    return () => {
      if (box.matches(":popover-open")) box.hidePopover();
      readLive().props.onFullscreenChange?.(false);
    };
  };
  // Light dismiss (Escape) closes the popover without React.
  const onBoxToggle = (event: ToggleEvent<HTMLDivElement>) => {
    if (event.newState === "closed") setDisplayMode("inline");
  };
  const onBoxBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (
      displayMode === "fullscreen" &&
      next instanceof Node &&
      !event.currentTarget.contains(next)
    ) {
      setDisplayMode("inline");
    }
  };

  const lastPageCall = useRef<McpAppToolCall | undefined>(undefined);
  const sendToolCall = useStableCallback((host: McpAppHost) => {
    if (toolCall === undefined) return;
    // A parked page cannot make the follow-up reads triggered by a new result.
    if (page && (!props.active || lastPageCall.current === toolCall)) return;
    if (page) lastPageCall.current = toolCall;
    // A page opening another row hands its running app the new call.
    if (page && toolCall.result !== undefined) {
      host.replaceToolCall({ arguments: toolCall.arguments, result: toolCall.result });
    } else {
      host.setToolCall(toolCall);
    }
  });
  const attachFrame = useStableCallback((frame: HTMLIFrameElement) => {
    if (appDocument === null) return;
    frameRef.current = frame;
    const hostContext = (): McpAppHostContext => {
      const current = readLive();
      return {
        theme: current.theme.appearance,
        styles: {
          variables: mcpAppStyleVariables(current.theme.variables),
          ...(current.props.hostControlsCss === undefined
            ? {}
            : { css: { controls: current.props.hostControlsCss } }),
        },
        displayMode: current.displayMode,
        availableDisplayModes: canFullscreen ? ["inline", "fullscreen"] : ["inline"],
        containerDimensions:
          current.displayMode === "fullscreen"
            ? {
                width: frameRef.current?.clientWidth || window.innerWidth,
                height: frameRef.current?.clientHeight || window.innerHeight,
              }
            : fillPage
              ? { width: current.width, height: current.boxHeight }
              : { width: current.width, maxHeight: MCP_APP_MAX_HEIGHT },
        platform: isElectron ? "desktop" : "web",
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: `t3-code/${APP_VERSION}`,
        deviceCapabilities: {
          touch: window.matchMedia("(pointer: coarse)").matches,
          hover: window.matchMedia("(hover: hover)").matches,
        },
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        ...(current.toolDefinition === undefined
          ? {}
          : { toolInfo: { tool: current.toolDefinition } }),
      };
    };
    // Return inline so approvals stay visible above the app.
    const ask = async (message: string) => {
      flushSync(() => setDisplayMode("inline"));
      const approved = await requestConfirmDialog(message);
      if (approved === undefined) {
        throw new McpAppHostRefusal({ message: "T3 could not ask for approval here." });
      }
      return approved;
    };
    const scope = () => {
      const { environmentId, target } = readLive().props;
      return { environmentId, input: target };
    };
    const openAppLink = async (url: string) => {
      requireActive();
      if (document.activeElement !== frameRef.current || !navigator.userActivation?.isActive) {
        throw new McpAppHostRefusal({ message: "Links open only from a click in the app." });
      }
      await readLive().props.handlers.openAppLink?.(url);
    };
    const requireActive = () => {
      if (!readLive().props.active) {
        throw new McpAppHostRefusal({ message: "The app is in the background." });
      }
    };
    const requireCurrentDocument = () => {
      if (hostRef.current !== host) {
        throw new McpAppHostRefusal({ message: "The app document was closed." });
      }
    };
    const documentLink = attachMcpAppDocumentLink(
      frame,
      appDocument.proof,
      (data) => host.receive(data),
      (reason) => {
        hostRef.current = null;
        host.dispose();
        if (reason === "missing") setBridgeMissing(true);
        else setNavigatedAway(true);
        setDisplayMode("inline");
      },
      readLive().props.documentCss,
    );
    const host = makeMcpAppHost({
      app,
      hostVersion: APP_VERSION,
      ...(page
        ? {
            renderMarkdown: async (text: string) => {
              requireActive();
              const { renderPageMarkdown } = await loadPageMarkdown();
              return renderPageMarkdown(text, requireCurrentDocument);
            },
          }
        : {}),
      ...(props.handlers.experimentalCapabilities
        ? { experimentalCapabilities: props.handlers.experimentalCapabilities }
        : {}),
      post: documentLink.post,
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        requireActive();
        const { environmentId, input } = scope();
        const current = readLive().props;
        if (isMcpAppPageTarget(input) && current.toolCall?.readOnlyTools?.includes(name)) {
          const checkRead = () => {
            requireCurrentDocument();
            requireActive();
            if (readLive().props.toolCall !== current.toolCall) {
              throw new McpAppHostRefusal({ message: "The app page changed." });
            }
          };
          const shared = current.handlers.sharedRead?.(name, args);
          if (shared) {
            const result = await shared;
            checkRead();
            if (result !== null) return result;
          }
          const result = await readLive().callTool({
            environmentId,
            input: { ...input, readOnlyName: name, arguments: args },
          });
          checkRead();
          if (result._tag !== "Success") throw commandFailure(result);
          return result.value;
        }
        const consumeClick =
          isMcpAppPageTarget(input) &&
          document.activeElement === frameRef.current &&
          navigator.userActivation?.isActive === true
            ? documentLink.captureClick()
            : undefined;
        const info = await readLive().toolInfo({ environmentId, input: { ...input, name } });
        requireCurrentDocument();
        requireActive();
        if (info._tag !== "Success") throw commandFailure(info);
        if (!info.value.callable)
          throw new McpAppHostRefusal({ message: "This app cannot call that tool." });
        const tool = info.value.tool;
        const destructive =
          Predicate.isObject(tool) &&
          Predicate.isObject(tool.annotations) &&
          tool.annotations.destructiveHint === true;
        if (
          !info.value.readOnly &&
          !(
            consumeClick?.() &&
            !destructive &&
            current.toolCall === readLive().props.toolCall &&
            readLive().props.handlers.skipToolConfirmation?.(name, args)
          )
        ) {
          const approved = await ask(
            `${m(msg`Allow ${{ server: app.server }} to run ${{ tool: info.value.title ?? name }}?`)}\n${JSON.stringify(args, null, 2)}`,
          );
          if (approved !== true) throw new McpAppHostRefusal({ message: "Declined by the user." });
        }
        requireCurrentDocument();
        requireActive();
        const result = await readLive().callTool({
          environmentId,
          input: { ...input, name, arguments: args },
        });
        if (result._tag !== "Success") throw commandFailure(result);
        if (!info.value.readOnly) {
          const latest = readLive().props;
          // Refresh the live page, but never deliver a completed write to a replacement document.
          const sameDocument = hostRef.current === host && latest.environmentId === environmentId;
          const owner = sameDocument ? latest : current;
          owner.handlers.afterChange?.(
            name,
            result.value,
            sameDocument &&
              latest.active &&
              Equal.equals(latest.target, current.target) &&
              Equal.equals(latest.toolCall?.arguments ?? {}, current.toolCall?.arguments ?? {}),
          );
        }
        return result.value;
      },
      readResource: async ({ uri }) => {
        requireActive();
        const { environmentId, input } = scope();
        const result = await readLive().readResource({
          environmentId,
          input: { ...input, uri },
        });
        if (result._tag !== "Success") throw commandFailure(result);
        return result.value;
      },
      openLink: async (url) => {
        if (document.activeElement !== frameRef.current || !navigator.userActivation?.isActive) {
          throw new McpAppHostRefusal({ message: "Links open only from a click in the app." });
        }
        window.open(url, "_blank", "noopener,noreferrer");
      },
      ...(page ? { openAppLink } : {}),
      sendMessage: async (text) => {
        requireActive();
        const send = readLive().props.handlers.sendMessage;
        if (send === undefined)
          throw new McpAppHostRefusal({ message: "Messages are not available here." });
        if (!page) {
          const approved = await ask(
            `${m(msg`Send this message from ${{ server: app.server }}?`)}\n${text}`,
          );
          if (approved !== true) throw new McpAppHostRefusal({ message: "Declined by the user." });
          requireCurrentDocument();
        }
        await send(text, () => {
          requireCurrentDocument();
          requireActive();
        });
      },
      updateModelContext: (context) => readLive().props.handlers.updateModelContext(context),
      requestDisplayMode: async (mode) => {
        const otherFullscreen = document.querySelector("[data-mcp-app-fullscreen]");
        if (
          mode === "fullscreen" &&
          (!canFullscreen ||
            document.activeElement !== frameRef.current ||
            !navigator.userActivation?.isActive ||
            performance.now() - lastPageInputAt < PAGE_ACTIVATION_MS ||
            readLive().props.awaitingUser === true ||
            isConfirmDialogActive() ||
            (otherFullscreen !== null && otherFullscreen !== boxRef.current))
        ) {
          return readLive().displayMode;
        }
        setDisplayMode(mode);
        return mode;
      },
      downloadFile: async (files) => {
        requireActive();
        const names = files.map((file) => file.name).join(", ");
        const approved = await ask(m(msg`Save ${{ names }} from ${{ server: app.server }}?`));
        if (approved !== true) throw new McpAppHostRefusal({ message: "Declined by the user." });
        requireCurrentDocument();
        requireActive();
        for (const file of files) {
          requireCurrentDocument();
          requireActive();
          let bytes: Uint8Array | undefined;
          let mimeType = file.mimeType ?? "application/octet-stream";
          if (file._tag === "embedded") {
            bytes = file.bytes;
          } else {
            const { environmentId, input } = scope();
            const read = await readLive().readResource({
              environmentId,
              input: { ...input, uri: file.uri },
            });
            if (read._tag !== "Success") throw commandFailure(read);
            const content = read.value.contents[0];
            bytes = mcpResourceBytes(content);
            const declared = (content as { readonly mimeType?: unknown } | undefined)?.mimeType;
            if (typeof declared === "string") mimeType = declared;
          }
          if (bytes === undefined)
            throw new McpAppHostRefusal({ message: `${file.name} has no contents.` });
          if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
            throw new McpAppHostRefusal({ message: `${file.name} is too large to save.` });
          }
          requireCurrentDocument();
          requireActive();
          saveBlob(new Blob([bytes.slice()], { type: mimeType }), file.name);
        }
      },
      onRequestTeardown: () => {
        if (readLive().displayMode === "fullscreen") {
          setDisplayMode("inline");
          return;
        }
        // A replacement document may have mounted while this one wound down.
        void host.teardown().then(() => {
          if (hostRef.current === host) setClosed(true);
        });
      },
      onSizeChanged: (size) => {
        // Ignore fullscreen height when restoring inline sizing.
        if (readLive().displayMode === "fullscreen") return;
        if (size.height !== undefined) setHeight(clampMcpAppHeight(size.height));
      },
    });
    documentLinkRef.current = documentLink;
    hostRef.current = host;
    lastPageCall.current = undefined;
    sendToolCall(host);
    return () => {
      hostRef.current = null;
      frameRef.current = null;
      void host.teardown();
      host.dispose();
      documentLinkRef.current = null;
      documentLink.dispose();
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pooled iframe can attach before the app catalog identifies its stylesheet
  useEffect(() => {
    documentLinkRef.current?.setDocumentCss(props.documentCss);
  }, [props.documentCss]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes theme, size, display mode and tool definition to the MCP app host in the iframe
  useEffect(() => {
    hostRef.current?.updateHostContext();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Context changes trigger a resend.
  }, [theme, width, boxHeight, displayMode, toolDefinition, props.hostControlsCss]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends a changed tool call to the MCP app host; a new host gets it when it attaches
  useEffect(() => {
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A changed call is resent.
    if (hostRef.current !== null) sendToolCall(hostRef.current);
  }, [toolCall, props.active]);

  if (closed) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-muted-foreground text-xs">
        <span>
          <T>
            The <Var>{app.server}</Var> app was closed
          </T>
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            setAppDocument(null);
            setDocumentId(randomUUID());
            setClosed(false);
          }}
        >
          <T>Show app</T>
        </Button>
      </div>
    );
  }

  // Only a server that binds the app to its document gets a bridge; without one the app cannot run.
  if (
    bridgeMissing ||
    (appDocument === null && asset._tag === "Success" && asset.mcpAppDocumentProof === undefined)
  ) {
    return (
      <p className="rounded-lg border border-border px-3 py-2 text-muted-foreground text-xs">
        <T>
          The <Var>{app.server}</Var> app needs a newer <Var>{APP_BASE_NAME}</Var> server on this
          environment. Update the server to use it.
        </T>
      </p>
    );
  }

  const fullscreen = displayMode === "fullscreen";
  return (
    // Preserve inline row height during fullscreen to prevent timeline jumps.
    <div
      // Content-box keeps the iframe at the height the app reported.
      className={cn(
        app.prefersBorder === true && !page
          ? "box-content overflow-hidden rounded-lg border border-border"
          : undefined,
        fillPage && "flex min-h-0 flex-1 flex-col",
      )}
      style={fillPage ? undefined : { height }}
    >
      <div
        ref={attachBox}
        // Preserve the frame's parent to avoid reloads; the top layer escapes timeline containment.
        {...(canFullscreen
          ? { popover: "auto" as const, onToggle: onBoxToggle, onBlur: onBoxBlur }
          : {})}
        data-mcp-app-fullscreen={fullscreen ? "" : undefined}
        className={cn(
          "relative size-full overflow-hidden",
          fullscreen
            ? "fixed inset-0 m-0 flex h-dvh max-h-none w-dvw max-w-none flex-col border-0 bg-background p-0"
            : "block! static! m-0 border-0 bg-transparent p-0 text-inherit",
        )}
        // Keep the header clear of the native window controls.
        style={fullscreen ? { paddingTop: nativeTitlebarHeight } : undefined}
      >
        {fullscreen ? (
          <div
            ref={attachFullscreenChrome}
            className="flex h-10 shrink-0 items-center justify-between border-border border-b px-3 text-sm"
          >
            <span className="truncate">{app.server}</span>
            <Button
              aria-label={gt`Exit full screen`}
              size="icon-sm"
              variant="ghost"
              onClick={() => setDisplayMode("inline")}
            >
              <Minimize2Icon className="size-4" />
            </Button>
          </div>
        ) : null}
        {navigatedAway ? (
          <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
            <T>
              The <Var>{app.server}</Var> app left its page and was stopped
            </T>
          </p>
        ) : appDocument !== null ? (
          <iframe
            ref={attachFrame}
            src={appDocument.src}
            referrerPolicy="no-referrer"
            title={gt`${{ server: app.server }} app`}
            // Omitting allow-same-origin isolates the app from the session.
            sandbox="allow-scripts allow-forms"
            allow={mcpAppAllowAttribute(app.permissions)}
            className={cn("block w-full border-0", fullscreen ? "min-h-0 flex-1" : "h-full")}
            style={{ colorScheme: theme.appearance }}
          />
        ) : asset._tag === "Failure" ? (
          <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
            <T>
              Unable to load the <Var>{app.server}</Var> app
            </T>
          </p>
        ) : null}
      </div>
    </div>
  );
}
