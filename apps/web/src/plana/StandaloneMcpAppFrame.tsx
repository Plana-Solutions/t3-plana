import {
  makeMcpAppHost,
  McpAppHostRefusal,
  type McpAppCallToolResult,
  type McpAppHost,
} from "@t3tools/client-runtime/mcp-apps";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { mcpAppAllowAttribute } from "@t3tools/shared/mcpApp";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, T, useGT, Var } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { APP_BASE_NAME, APP_VERSION } from "../branding";
import {
  advanceMcpAppFrameLoad,
  buildWebMcpAppHostContext,
  downloadMcpAppFiles,
  mcpAppCommandFailure,
  openMcpAppExternalLink,
} from "../components/chat/McpAppFrame";
import { attachMcpAppDocumentLink } from "../components/chat/mcpAppDocumentLink";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useHtmlRenderTheme } from "../hooks/useHtmlRenderTheme";
import { useScratchProject } from "../hooks/useScratchProject";
import { useStableCallback } from "../hooks/useStableCallback";
import { m } from "../i18n/messages";
import { observeResize } from "../lib/observeResize";
import { useProjects } from "../state/entities";
import { useEnvironment } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import {
  clearActiveWorkspaceMcpItem,
  fetchWorkspaceMcpApps,
  getWorkspaceMcpAppsSnapshot,
  parseWorkspaceMcpUiLink,
  setActiveWorkspaceMcpItem,
  type WorkspaceMcpActiveItem,
  type WorkspaceMcpAppPage,
} from "./workspaceMcpApps";
import { useWorkspaceMcpEnvironmentId, workspaceMcpEnvironment } from "./workspaceMcpEnvironment";

const isMcpAppHostRefusal = Schema.is(McpAppHostRefusal);

function buildItemToolInput(
  pageSlug: string,
  pageUri: string,
  activeItem: WorkspaceMcpActiveItem | null,
) {
  if (activeItem && activeItem.appSlug === pageSlug) {
    return {
      resourceUri: activeItem.uri,
      itemId: activeItem.id,
      itemName: activeItem.label,
    };
  }
  return { resourceUri: pageUri };
}

function StandaloneMcpAppFrameInstance({
  page,
  activeItem,
  visible,
  onReload,
}: {
  readonly page: WorkspaceMcpAppPage;
  readonly activeItem: WorkspaceMcpActiveItem | null;
  readonly visible: boolean;
  readonly onReload: () => void;
}): ReactNode {
  const gt = useGT();
  const theme = useHtmlRenderTheme();
  const environmentId = useWorkspaceMcpEnvironmentId();
  const environmentConnected = useEnvironment(environmentId)?.connection.phase === "connected";
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const hostRef = useRef<McpAppHost | null>(null);
  const postRef = useRef<((message: unknown) => void) | null>(null);
  const initializedRef = useRef(false);
  const sentToolInputRef = useRef<string | null>(null);
  const boxSizeRef = useRef<{ width: number; height: number }>({ width: 960, height: 720 });
  const loadsRef = useRef({ generation: 0, count: 0 });
  const [src, setSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastConnected, setLastConnected] = useState(environmentConnected);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  if (lastConnected !== environmentConnected) {
    setLastConnected(environmentConnected);
    if (environmentConnected) setLoadError(null);
  }

  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const navigate = useNavigate();

  const resolveUiUrl = useAtomCommand(workspaceMcpEnvironment.resolveUiUrl, {
    reportFailure: false,
  });
  const callToolCommand = useAtomCommand(workspaceMcpEnvironment.callTool, {
    reportFailure: false,
  });

  const requestReload = useStableCallback(onReload);
  const readLive = useStableCallback(() => ({
    theme,
    page,
  }));

  // Resolve and latch the first authenticated UI URL once per frame instance once connected;
  // theme changes afterward update over `ui/notifications/host-context-changed` without reloading.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves a one-time authenticated iframe URL for this keyed frame
  useEffect(() => {
    if (src !== null || environmentId === null || !environmentConnected) return;
    let cancelled = false;
    void resolveUiUrl({
      environmentId,
      input: { uiUrl: page.uiUrl, colorScheme: readLive().theme.appearance },
    }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setLoadError(null);
        setSrc(result.value);
      } else {
        setLoadError(mcpAppCommandFailure(result).message);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [environmentConnected, environmentId, page.uiUrl, readLive, resolveUiUrl, src]);

  const handleOpenLink = useStableCallback(async (url: string) => {
    const parsedUi = parseWorkspaceMcpUiLink(url);
    if (parsedUi) {
      if (parsedUi.itemId) {
        const known = (getWorkspaceMcpAppsSnapshot().sidebarItemsBySlug[parsedUi.slug] ?? []).find(
          (item) => item.id === parsedUi.itemId,
        );
        setActiveWorkspaceMcpItem(parsedUi.slug, {
          id: parsedUi.itemId,
          label: known?.label ?? parsedUi.itemId,
          ...(known?.subtitle ? { subtitle: known.subtitle } : {}),
          ...(known?.badge ? { badge: known.badge } : {}),
          uri: known?.uri ?? url,
        });
      } else {
        clearActiveWorkspaceMcpItem();
      }
      await navigate({
        to: "/pages/$slug",
        params: { slug: parsedUi.slug },
      });
      return;
    }
    openMcpAppExternalLink(url, frameRef.current);
  });

  const dispatchAiPrompt = useStableCallback(async (text: string) => {
    const activeEnvId = environmentId;
    const preferredProject =
      (activeEnvId !== null
        ? projects.find(
            (project) => project.archivedAt == null && project.environmentId === activeEnvId,
          )
        : undefined) ??
      projects.find((project) => project.archivedAt == null) ??
      null;
    const scratchEnvId = scratchEnvironmentId(activeEnvId);

    let dispatched = false;
    try {
      if (preferredProject) {
        await handleNewThread(
          scopeProjectRef(preferredProject.environmentId, preferredProject.id),
          { prompt: text },
        );
        dispatched = true;
      } else if (scratchEnvId !== null) {
        const scratch = await openScratchProject(scratchEnvId);
        if (scratch) {
          await handleNewThread(scopeProjectRef(scratch.environmentId, scratch.id), {
            prompt: text,
          });
          dispatched = true;
        }
      }
    } catch (err) {
      const description = err instanceof Error ? err.message : String(err);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not open new conversation")),
          description,
        }),
      );
      throw isMcpAppHostRefusal(err) ? err : new McpAppHostRefusal({ message: description });
    }
    if (!dispatched) {
      const refusal = new McpAppHostRefusal({
        message: "No connected environment can start a thread.",
      });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not open new conversation")),
          description: refusal.message,
        }),
      );
      throw refusal;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg("AI prompt sent from MCP App")),
        description: text.length > 110 ? `${text.slice(0, 110)}…` : text,
      }),
    );
  });

  const invokeTool = useStableCallback(
    async (input: {
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    }): Promise<McpAppCallToolResult> => {
      // A frame kept alive in the background must not keep calling the workspace server.
      if (!visible) {
        throw new McpAppHostRefusal({ message: "The app is in the background." });
      }
      if (environmentId === null) {
        throw new McpAppHostRefusal({ message: "No environment is connected." });
      }
      const workspace = new URLSearchParams(page.uiUrl.split("?")[1]).get("w") ?? "";
      const result = await callToolCommand({
        environmentId,
        input: {
          slug: page.slug,
          name: input.name,
          arguments: input.arguments,
          workspace,
        },
      });
      if (result._tag !== "Success") {
        throw mcpAppCommandFailure(result);
      }
      if (!input.name.endsWith(".list") && !input.name.endsWith(".search")) {
        void fetchWorkspaceMcpApps(true);
      }
      return result.value;
    },
  );

  const onFrameLoad = () => {
    const result = advanceMcpAppFrameLoad(loadsRef.current, 0);
    loadsRef.current = result.next;
    if (result.exceeded) {
      hostRef.current?.dispose();
      setNavigatedAway(true);
    }
  };

  // Keep ref callback identity stable across `listPages` refreshes so React 19 does not tear down
  // the live SEP-1865 host bridge while the iframe stays mounted.
  const attachFrame = (frame: HTMLIFrameElement) => {
    frameRef.current = frame;
    initializedRef.current = false;
    let unmounted = false;
    const initialPage = readLive().page;
    const documentLink = attachMcpAppDocumentLink(
      frame,
      (data) => {
        if (unmounted) return;
        if ((data as { method?: unknown } | null)?.method === "ui/notifications/initialized") {
          initializedRef.current = true;
        }
        host.receive(data);
      },
      () => setBridgeMissing(true),
    );
    postRef.current = documentLink.post;
    const host = makeMcpAppHost({
      app: {
        attachmentId: `workspace-mcp-app-${initialPage.slug}`,
        server: initialPage.label,
        tool: initialPage.slug,
        resourceUri: initialPage.uri,
        ...(initialPage.permissions === undefined ? {} : { permissions: initialPage.permissions }),
      },
      hostVersion: APP_VERSION,
      post: documentLink.post,
      hostContext: () =>
        buildWebMcpAppHostContext({
          theme: readLive().theme,
          displayMode: "inline",
          availableDisplayModes: ["inline"],
          containerDimensions: {
            width: boxSizeRef.current.width,
            height: boxSizeRef.current.height,
          },
        }),
      callTool: invokeTool,
      readResource: async ({ uri }) => {
        throw new McpAppHostRefusal({ message: `Unsupported resource read: ${uri}` });
      },
      openLink: handleOpenLink,
      allowedLinkSchemes: ["http", "https", "ui"],
      sendMessage: dispatchAiPrompt,
      updateModelContext: async () => undefined,
      requestDisplayMode: async () => "inline",
      downloadFile: async (files) => {
        await downloadMcpAppFiles({
          serverLabel: readLive().page.label,
          files,
          ask: async (message) => {
            const approved = await requestConfirmDialog(message);
            if (approved === undefined) {
              throw new McpAppHostRefusal({ message: "T3 could not ask for approval here." });
            }
            return approved;
          },
        });
      },
      onRequestTeardown: () => {
        void host.teardown().then(() => {
          if (hostRef.current === host) requestReload();
        });
      },
      onSizeChanged: () => undefined,
    });
    hostRef.current = host;

    const initialToolInput = buildItemToolInput(
      initialPage.slug,
      initialPage.uri,
      getWorkspaceMcpAppsSnapshot().activeItem,
    );
    sentToolInputRef.current = JSON.stringify(initialToolInput);
    host.setToolCall({ arguments: initialToolInput, result: undefined });

    window.addEventListener("message", documentLink.receive);

    return () => {
      unmounted = true;
      window.removeEventListener("message", documentLink.receive);
      void host.teardown();
      hostRef.current = null;
      postRef.current = null;
      frameRef.current = null;
      initializedRef.current = false;
    };
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes live T3 theme changes to the embedded iframe host context
  useEffect(() => {
    hostRef.current?.updateHostContext();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Theme changes trigger a resend.
  }, [theme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the embedded iframe when the active sidebar item changes without reloading it
  useEffect(() => {
    if (!visible || !initializedRef.current) return;
    const toolInput = buildItemToolInput(page.slug, page.uri, activeItem);
    const serialized = JSON.stringify(toolInput);
    if (serialized === sentToolInputRef.current) return;
    sentToolInputRef.current = serialized;
    postRef.current?.({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: toolInput },
    });
  }, [page.slug, page.uri, activeItem, visible]);

  const attachFrameBox = (node: HTMLDivElement | null) => {
    if (!node) return;
    boxSizeRef.current = {
      width: Math.round(node.clientWidth) || 960,
      height: Math.round(node.clientHeight) || 720,
    };
    return observeResize(node, ([entry]) => {
      if (!entry) return;
      boxSizeRef.current = {
        width: Math.round(entry.contentRect.width) || 960,
        height: Math.round(entry.contentRect.height) || 720,
      };
      hostRef.current?.updateHostContext();
    });
  };

  if (bridgeMissing) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="max-w-md text-xs text-muted-foreground">
          <T>
            The <Var>{page.label}</Var> app needs a newer <Var>{APP_BASE_NAME}</Var> server on this
            environment. Update the server to use it.
          </T>
        </p>
        <Button onClick={requestReload} size="sm" variant="outline">
          <T>Try again</T>
        </Button>
      </div>
    );
  }

  if (navigatedAway) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-xs text-muted-foreground">
          <T>
            The <Var>{page.label}</Var> app left its page and was stopped
          </T>
        </p>
        <Button onClick={requestReload} size="sm" variant="outline">
          <T>Try again</T>
        </Button>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-sm font-medium text-foreground">
          <T>
            Could not load MCP App: <Var>{page.label}</Var>
          </T>
        </p>
        <p className="max-w-md text-xs text-muted-foreground">{loadError}</p>
        <Button onClick={requestReload} size="sm" variant="outline">
          <T>Try again</T>
        </Button>
      </div>
    );
  }

  if (src === null) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-sm text-muted-foreground">
        <Spinner className="size-5" />
        <span>
          <T>
            Loading MCP App (<Var>{page.label}</Var>)…
          </T>
        </span>
      </div>
    );
  }

  return (
    <div ref={attachFrameBox} className="flex min-h-[420px] flex-1">
      <iframe
        ref={attachFrame}
        src={src}
        title={gt`${{ app: page.label }} app`}
        // Omitting allow-same-origin isolates the app from the session.
        sandbox="allow-scripts allow-forms allow-downloads"
        allow={mcpAppAllowAttribute(page.permissions)}
        onLoad={onFrameLoad}
        className="h-full min-h-[420px] w-full flex-1 border-0 bg-background"
        style={{ colorScheme: theme.appearance }}
      />
    </div>
  );
}

export function StandaloneMcpAppFrame({
  page,
  activeItem,
  visible,
}: {
  readonly page: WorkspaceMcpAppPage;
  readonly activeItem: WorkspaceMcpActiveItem | null;
  readonly visible: boolean;
}): ReactNode {
  const [reloadNonce, setReloadNonce] = useState(0);
  return (
    <StandaloneMcpAppFrameInstance
      key={`${page.uiUrl}:${reloadNonce}`}
      page={page}
      activeItem={activeItem}
      visible={visible}
      onReload={() => setReloadNonce((n) => n + 1)}
    />
  );
}
