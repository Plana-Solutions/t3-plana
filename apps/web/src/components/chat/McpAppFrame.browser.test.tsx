import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { readConfirmDialogState, subscribeConfirmDialogHost } from "~/confirmDialog";

import {
  injectMcpAppDocumentBootstrap,
  MCP_APP_DOCUMENT_MESSAGE,
  MCP_APP_DOCUMENT_TIMEOUT_MS,
} from "@t3tools/shared/mcpApp";

import "~/index.css";
import { fakeTimers, render } from "../../../test/render";

const DOCUMENT_PROOF = "document-proof";

const sizeChanged = (height: number) =>
  `parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: ${height} } }, "*");`;
const REPLACEMENT_URL = `data:text/html,${encodeURIComponent("<p>App documentation</p>")}`;
// Served as the server serves an app: the document bootstrap is its first script.
const NAVIGATING_APP_HTML = injectMcpAppDocumentBootstrap(
  `<script>
addEventListener("message", (event) => {
  if (event.data === "leave") location.href = ${JSON.stringify(REPLACEMENT_URL)};
  else if (event.data?.id === "init") ${sizeChanged(321)}
});
parent.postMessage({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} }, "*");
</script>`,
  DOCUMENT_PROOF,
);

// What an app asks its host for: a resource, a tool call and a model-context update.
const HOST_REQUESTS = `
const ask = (id, method, params) => parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
ask("init", "ui/initialize", {});
ask(1, "resources/read", { uri: "ui://demo/other" });
ask(2, "tools/call", { name: "list", arguments: {} });
ask(3, "ui/update-model-context", { content: [{ type: "text", text: "note" }] });
${sizeChanged(777)}`;

const asset = vi.hoisted(() => ({
  html: "",
  proof: undefined as string | undefined,
  loading: false,
}));
const commands = vi.hoisted(() => ({
  labels: [] as Array<string>,
  pendingWrite: undefined as Promise<void> | undefined,
  readOnly: true,
  destructive: false,
}));
const setup = (html: string, proof: string | null = DOCUMENT_PROOF) => {
  asset.html = html;
  asset.proof = proof ?? undefined;
  asset.loading = false;
  commands.labels = [];
  commands.readOnly = true;
  commands.destructive = false;
};

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) =>
    async (request: { input?: { readOnlyName?: string } }) => {
      commands.labels.push(command.label);
      if (
        command.label === "environment-command:mcp-apps:call-tool" &&
        !request.input?.readOnlyName &&
        commands.pendingWrite
      )
        await commands.pendingWrite;
      return {
        _tag: "Success",
        value: {
          callable: true,
          readOnly: commands.readOnly,
          tool: commands.destructive ? { annotations: { destructiveHint: true } } : undefined,
          content: [],
          contents: [],
        },
      };
    }) as never,
}));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () =>
    asset.loading
      ? { _tag: "Loading" }
      : {
          _tag: "Success",
          url: `data:text/html,${encodeURIComponent(asset.html)}`,
          ...(asset.proof === undefined ? {} : { mcpAppDocumentProof: asset.proof }),
          expiresAt: Date.now() + 60 * 60_000,
        },
}));

import { McpAppFrame, McpAppFrameView } from "./McpAppFrame";
import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink";

describe("McpAppFrame", () => {
  it("stops the bridge when the app navigates away", async () => {
    setup(NAVIGATING_APP_HTML);
    const element = () => (
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />
    );
    await using screen = await render(element());
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    const row = frame.parentElement!.parentElement!;
    // The app resizes only after the host's answer reached it, so the bridge works both ways.
    await expect.element(row).toHaveStyle({ height: "321px", borderTopWidth: "0px" });

    // A tool update hands the row an equal app in a new object, which re-attaches the host.
    await screen.rerender(element());
    frame.contentWindow!.postMessage("leave", "*");
    await expect
      .element(screen.getByText("The Demo app left its page and was stopped"))
      .toBeInTheDocument();
    expect(row.style.height).toBe("321px");
  });

  it("reports an unsupported server before mounting the app", async () => {
    setup("<p>Saved app</p>", null);
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );

    await expect
      .element(
        screen.getByText(
          "The Demo app needs a newer T3 Code server on this environment. Update the server to use it.",
        ),
      )
      .toBeInTheDocument();
    expect(screen.getByTitle("Demo app").query()).toBeNull();
    expect(commands.labels).toEqual([]);
  });

  it("frames an app that requests a border without shrinking its height", async () => {
    setup(NAVIGATING_APP_HTML);
    const renderFrame = (prefersBorder: boolean) => (
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
          prefersBorder,
        }}
        onSendMessage={undefined}
      />
    );
    await using screen = await render(renderFrame(true));
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    const row = frame.parentElement!.parentElement!;
    await expect.element(row).toHaveStyle({ height: "321px", borderTopWidth: "1px" });
    expect(frame.clientHeight).toBe(321);

    await screen.rerender(renderFrame(false));
    await expect.element(row).toHaveStyle({ height: "321px", borderTopWidth: "0px" });
  });

  it("answers an app whose document carries the bootstrap", async () => {
    setup(injectMcpAppDocumentBootstrap(`<script>${HOST_REQUESTS}</script>`, DOCUMENT_PROOF));
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    await expect.element(frame.parentElement!.parentElement!).toHaveStyle({ height: "777px" });
    await vi.waitFor(() =>
      expect(commands.labels.toSorted()).toEqual([
        "environment-command:mcp-apps:call-tool",
        "environment-command:mcp-apps:read-resource",
        "environment-command:mcp-apps:tool-info",
        "environment-command:mcp-apps:update-model-context",
      ]),
    );
  });
});

describe("McpAppFrameView as a page", () => {
  it.each([
    { target: "button", destructive: false, writes: 1 },
    { target: "button", destructive: true, writes: 0 },
    { target: "div", destructive: false, writes: 0 },
  ])(
    "allows $writes writes before asking after a $target click (destructive $destructive)",
    async ({ target, destructive, writes }) => {
      setup(
        injectMcpAppDocumentBootstrap(
          `
      <${target} style="position:fixed;inset:0">Save</${target}>
      <script>
        const ask = (id, method, params) => parent.postMessage({jsonrpc:"2.0",id,method,params},"*");
        addEventListener("message", ({data}) => {
          if (data?.id === "init") ask("loaded", "ui/update-model-context", {});
          if (data?.id === "read") ask("first", "tools/call", {name:"items.save"});
          if (data?.id === "first") ask("second", "tools/call", {name:"items.save"});
        });
        document.querySelector("${target}").onclick = () => ask("read", "tools/call", {name:"items.get"});
        ask("init","ui/initialize",{});
      </script>`,
          DOCUMENT_PROOF,
        ),
      );
      commands.readOnly = false;
      commands.destructive = destructive;
      const updateModelContext = vi.fn(async () => {});
      const afterChange = vi.fn();
      const unsubscribe = subscribeConfirmDialogHost(() => {});
      const write = Promise.withResolvers<void>();
      commands.pendingWrite = write.promise;
      try {
        const renderPage = () => (
          <div style={{ height: 300 }}>
            <McpAppFrameView
              environmentId={EnvironmentId.make("environment")}
              target={{ pageTool: "items.show" }}
              app={{
                attachmentId: "attachment",
                server: "executor",
                tool: "items.show",
                resourceUri: "ui://items/list",
              }}
              toolCall={{
                tool: { name: "items.show" },
                readOnlyTools: ["items.get"],
                arguments: {},
                result: { content: [] },
              }}
              active
              handlers={{
                sendMessage: undefined,
                updateModelContext,
                afterChange,
                skipToolConfirmation: (name) => name === "items.save",
              }}
            />
          </div>
        );
        await using screen = await render(renderPage());
        await vi.waitFor(() => expect(updateModelContext).toHaveBeenCalled());
        await userEvent.click(screen.getByTitle("executor app"));
        if (writes) {
          await vi.waitFor(() =>
            expect(
              commands.labels.filter((label) => label === "environment-command:mcp-apps:call-tool"),
            ).toHaveLength(2),
          );
          // A webhook refreshes the same record before the write response reaches the iframe.
          await screen.rerender(renderPage());
          write.resolve();
          await vi.waitFor(() =>
            expect(afterChange).toHaveBeenCalledWith("items.save", expect.anything(), true),
          );
        }
        await vi.waitFor(() => expect(readConfirmDialogState().status).toBe("confirming"));
        expect(afterChange).toHaveBeenCalledTimes(writes);
      } finally {
        write.resolve();
        commands.pendingWrite = undefined;
        unsubscribe();
      }
    },
  );

  it("answers through its handlers and refuses tools and resources in the background", async () => {
    setup(injectMcpAppDocumentBootstrap(`<script>${HOST_REQUESTS}</script>`, DOCUMENT_PROOF));
    const updateModelContext = vi.fn(async () => {});
    await using _screen = await render(
      <McpAppFrameView
        environmentId={EnvironmentId.make("environment")}
        target={{ pageTool: "items.show_items" }}
        app={{
          attachmentId: "attachment",
          server: "executor",
          tool: "items.show_items",
          resourceUri: "ui://items/list",
        }}
        toolCall={{ tool: { name: "items.show_items" }, arguments: {}, result: { content: [] } }}
        active={false}
        handlers={{ sendMessage: undefined, updateModelContext }}
      />,
    );
    await vi.waitFor(() => {
      expect(updateModelContext).toHaveBeenCalledWith({
        content: [{ type: "text", text: "note" }],
      });
    });
    expect(commands.labels).toEqual([]);
  });

  it("updates the stylesheet and row call without reloading the app", async () => {
    setup(
      injectMcpAppDocumentBootstrap(
        `<style>html{--source:template}</style><script>
addEventListener("message", (event) => {
  if (event.data?.id === "init" && event.data.result.hostContext.toolInfo?.tool.name === "items.show_item") {
    parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
  }
  if (event.data?.method !== "ui/notifications/tool-input") return;
  const text = event.data.params.arguments.id + ":" + getComputedStyle(document.documentElement).getPropertyValue("--source");
  parent.postMessage({ jsonrpc: "2.0", id: text, method: "ui/update-model-context", params: { content: [{ type: "text", text }] } }, "*");
});
parent.postMessage({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} }, "*");
</script>`,
        DOCUMENT_PROOF,
      ),
    );
    const seen: Array<unknown> = [];
    const updateModelContext = vi.fn(async (params: { content?: unknown }) => {
      seen.push(params.content);
    });
    // StrictMode attaches a late-mounting frame twice; the second host still needs the call.
    const page = (id: string, documentCss?: string) => (
      <StrictMode>
        <McpAppFrameView
          environmentId={EnvironmentId.make("environment")}
          target={{ pageTool: "items.show_item" }}
          app={{
            attachmentId: "attachment",
            server: "executor",
            tool: "items.show_item",
            resourceUri: "ui://items/list",
          }}
          toolCall={{
            tool: { name: "items.show_item" },
            arguments: { id },
            result: { content: [] },
          }}
          documentCss={documentCss}
          active
          handlers={{ sendMessage: undefined, updateModelContext }}
        />
      </StrictMode>
    );
    asset.loading = true;
    await using screen = await render(page("1", "html{--source:host}"));
    asset.loading = false;
    await screen.rerender(page("1", "html{--source:host}"));
    const frame = screen.getByTitle("executor app").element();
    await vi.waitFor(() => expect(seen).toEqual([[{ type: "text", text: "1:host" }]]));
    await screen.rerender(page("2", ""));
    await vi.waitFor(() =>
      expect(seen).toEqual([
        [{ type: "text", text: "1:host" }],
        [{ type: "text", text: "2:template" }],
      ]),
    );
    await screen.rerender(page("3", "html{--source:late}"));
    await vi.waitFor(() => expect(seen.at(-1)).toEqual([{ type: "text", text: "3:late" }]));
    expect(screen.getByTitle("executor app").element()).toBe(frame);
  });
});

describe("McpApp document link", () => {
  it("closes a port with the wrong document proof", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const channel = new MessageChannel();
    const close = vi.spyOn(channel.port1, "close");
    const stop = vi.fn();
    const deliver = vi.fn();
    const link = attachMcpAppDocumentLink(frame, DOCUMENT_PROOF, deliver, stop);
    try {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frame.contentWindow,
          data: { t3: MCP_APP_DOCUMENT_MESSAGE, proof: "other-document" },
          ports: [channel.port1],
        }),
      );
      expect(stop).toHaveBeenCalledExactlyOnceWith("missing");
      expect(close).toHaveBeenCalledOnce();
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      link.dispose();
      channel.port2.close();
      frame.remove();
    }
  });

  it("stops a loaded frame with no bootstrap", () => {
    using _timers = fakeTimers();
    const frame = document.createElement("iframe");
    const stop = vi.fn();
    const link = attachMcpAppDocumentLink(frame, DOCUMENT_PROOF, vi.fn(), stop);
    try {
      frame.dispatchEvent(new Event("load"));
      vi.advanceTimersByTime(MCP_APP_DOCUMENT_TIMEOUT_MS);
      expect(stop).toHaveBeenCalledExactlyOnceWith("missing");
    } finally {
      link.dispose();
    }
  });
});
