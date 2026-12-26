import { assert, describe, expect, it } from "@effect/vitest";
import { McpAppPageOpened, type McpAppRequestError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  inbox,
  items,
  type FakeExecutorApp,
  makeFakeExecutor,
  pageUri,
  pagesLayer,
  withToken,
} from "./FakeExecutor.testkit.ts";
import * as McpAppPages from "./McpAppPages.ts";

/** As the result reaches a client: plain JSON. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const encodeOpenedPage = Schema.encodeEffect(Schema.toCodecJson(McpAppPageOpened));

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

const stringField = { type: "string" };
const projectSchema = {
  type: "object",
  properties: { app: stringField, desk: stringField, key: stringField },
  required: ["app", "desk", "key"],
};
const CASES_URI = "ui://cases/case.html";

/** An app whose only page takes a Plana project, as the sidebar opens it. */
const projectOnly = (
  properties: Record<string, unknown> = { project: projectSchema },
  extra: Partial<FakeExecutorApp["tools"][number]> = {},
): FakeExecutorApp => ({
  slug: "cases",
  tools: [
    {
      name: "show_case",
      required: ["project"],
      properties,
      readOnly: true,
      uri: CASES_URI,
      value: (args) => ({ project: args.project }),
      ...extra,
    },
  ],
  pages: { [CASES_URI]: "<!doctype html><title>Case</title>" },
});

const projectToolOf = (fake: ReturnType<typeof makeFakeExecutor>, hidden: Array<string> = []) =>
  Effect.gen(function* () {
    const state = yield* (yield* McpAppPages.McpAppPages).list();
    assert.strictEqual(state._tag, "ready");
    return state._tag === "ready" ? state.apps.map((app) => [app.id, app.projectTool]) : [];
  }).pipe(withToken, Effect.provide(pagesLayer(fake, { hidden })));

describe("McpAppPages", () => {
  it.effect("names the page that opens an app for one project, even when no page is global", () => {
    const withGlobal: FakeExecutorApp = {
      ...projectOnly(),
      tools: [
        ...projectOnly().tools,
        {
          name: "list_cases",
          readOnly: true,
          uri: CASES_URI,
          value: () => ({ cases: [] }),
        },
        {
          name: "a_optional_project",
          properties: { project: projectSchema },
          readOnly: true,
          uri: CASES_URI,
          value: () => ({}),
        },
      ],
    };
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list();
      assert.strictEqual(state._tag, "ready");
      const apps = state._tag === "ready" ? state.apps : [];
      // Of two candidates the sorted first wins, whatever order the server lists them in.
      assert.deepStrictEqual(
        apps.map((app) => [app.id, app.projectTool]),
        [
          ["cases", "cases.a_optional_project"],
          ["items", undefined],
        ],
      );
      assert.deepStrictEqual(
        apps[0]?.pages.map((page) => [page.pageTool, page.sidebar]),
        [
          ["cases.show_case", false],
          ["cases.list_cases", true],
          ["cases.a_optional_project", true],
        ],
      );
      const project = { app: "bygglov", desk: "main", key: "7" };
      const opened = yield* pages.open({ pageTool: "cases.show_case", arguments: { project } });
      assert.deepStrictEqual(plain(opened.toolCall.arguments), { project });
    }).pipe(withToken, Effect.provide(pagesLayer(makeFakeExecutor({ apps: [withGlobal, items] }))));
  });

  it.effect("lists a page that only takes a project as its app's one page", () =>
    Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list();
      assert.deepStrictEqual(plain(state._tag === "ready" ? state.apps : []), [
        {
          id: "cases",
          pages: [
            {
              pageTool: "cases.show_case",
              title: "show_case",
              resourceUri: pageUri("cases", CASES_URI),
              readOnly: true,
              sidebar: false,
            },
          ],
          projectTool: "cases.show_case",
          rows: [],
        },
      ]);
    }).pipe(withToken, Effect.provide(pagesLayer(makeFakeExecutor({ apps: [projectOnly()] })))),
  );

  it.effect("offers no project tool a project cannot open", () =>
    Effect.gen(function* () {
      const rejected = [
        // Another argument is required.
        projectOnly({ project: projectSchema, id: stringField }, { required: ["project", "id"] }),
        // `project` itself needs a field Plana does not have.
        projectOnly({
          project: {
            ...projectSchema,
            properties: { ...projectSchema.properties, x: stringField },
            required: ["app", "x"],
          },
        }),
        // A field that is not a string, or only some strings.
        projectOnly({
          project: {
            ...projectSchema,
            properties: { app: stringField, desk: stringField, key: { type: "number" } },
          },
        }),
        projectOnly({
          project: {
            ...projectSchema,
            properties: {
              app: stringField,
              desk: { type: "string", enum: ["a"] },
              key: stringField,
            },
          },
        }),
        // A field the schema does not declare.
        projectOnly({
          project: { ...projectSchema, properties: { app: stringField, desk: stringField } },
        }),
        // Not an object.
        projectOnly({ project: stringField }),
        projectOnly({}),
        // A page the model may not open.
        projectOnly(undefined, { visibility: ["app"] }),
      ];
      for (const app of rejected) {
        assert.deepStrictEqual(
          yield* projectToolOf(makeFakeExecutor({ apps: [app] })),
          app.tools[0]?.visibility === undefined ? [["cases", undefined]] : [],
        );
      }
    }),
  );

  it.effect("leaves the project tool off hidden apps", () =>
    Effect.gen(function* () {
      const fake = makeFakeExecutor({ apps: [projectOnly()] });
      assert.deepStrictEqual(yield* projectToolOf(fake), [["cases", "cases.show_case"]]);
      assert.deepStrictEqual(yield* projectToolOf(fake, ["cases"]), [["cases", undefined]]);
    }),
  );

  it.effect("a catalog change drops the cached tools and tells clients to re-list", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const changes = yield* pages.subscribeChanges.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      const listed = () => fake.requests.filter((r) => r.method === "tools/list").length;
      yield* pages.source("items.show_items");
      const before = listed();
      yield* pages.notifyChanged("items");
      yield* pages.source("items.show_items");
      assert.strictEqual(listed(), before);
      yield* pages.notifyCatalogChanged;
      assert.deepStrictEqual(yield* Fiber.join(changes), [{ app: "items" }, { catalog: true }]);
      yield* pages.source("items.show_items");
      assert.strictEqual(listed(), before + 1);
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("a late tools/list cannot repopulate the catalog after a change", () =>
    Effect.gen(function* () {
      const fake = makeFakeExecutor({ apps: [items] });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const client = fake.client.pipe(
        HttpClient.transformResponse(
          Effect.tap(() =>
            fake.requests.at(-1)?.method === "tools/list" &&
            fake.requests.filter((r) => r.method === "tools/list").length === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        const old = yield* Effect.forkChild(pages.source("items.show_items"));
        yield* Deferred.await(started);
        const other = yield* Effect.forkChild(pages.source("items.show_items"), {
          startImmediately: true,
        });
        yield* Effect.yieldNow;
        assert.lengthOf(
          fake.requests.filter((r) => r.method === "tools/list"),
          1,
        );
        fake.deploy([inbox]);
        yield* pages.notifyCatalogChanged;
        yield* pages.source("mcp-apps-inbox.list_inbox");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(old);
        yield* Fiber.join(other);
        assert.strictEqual(yield* reason(pages.source("items.show_items")), "not-a-page");
      }).pipe(withToken, Effect.provide(pagesLayer({ ...fake, client })));
    }),
  );

  it.effect("resolves saved rows by ID without listing them on the sidebar", () => {
    const app = projectOnly();
    const fake = makeFakeExecutor({
      apps: [
        {
          ...app,
          tools: [
            ...app.tools,
            {
              name: "list_items",
              uri: CASES_URI,
              visibility: ["app"],
              readOnly: true,
              required: ["rowId"],
              properties: { rowId: stringField },
              value: ({ rowId }) => ({
                items: [{ id: rowId, title: "Saved", tool: "show_case", arguments: { key: "1" } }],
              }),
            },
          ],
        },
      ],
    });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const catalog = yield* pages.list({ rowApps: [] });
      assert.deepStrictEqual(catalog._tag === "ready" && catalog.rowApps, []);
      yield* pages.list();
      yield* pages.list({ rowId: "unscoped" });
      const resolved = yield* pages.list({ rowApps: ["cases"], rowId: "saved" });
      assert.strictEqual(resolved._tag === "ready" && resolved.apps[0]?.rows[0]?.id, "saved");
      assert.deepStrictEqual(
        fake.requests.filter((r) => r.method === "tools/call").map((r) => r.params),
        [{ name: "cases.list_items", arguments: { rowId: "saved" } }],
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("lists pages, sidebar pages and list_items rows from every tools/list page", () => {
    const fake = makeFakeExecutor({ apps: [inbox, items], pageSize: 2 });
    const inboxUri = pageUri("mcp-apps-inbox", "ui://mcp-apps-inbox/inbox.html");
    const itemsUri = pageUri("items", "ui://items/list.html");
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list();
      assert.deepStrictEqual(state, {
        _tag: "ready",
        server: "executor",
        apps: [
          {
            id: "mcp-apps-inbox",
            pages: [
              {
                pageTool: "mcp-apps-inbox.list_inbox",
                title: "list_inbox",
                resourceUri: inboxUri,
                readOnly: true,
                sidebar: true,
              },
              {
                pageTool: "mcp-apps-inbox.read_message",
                title: "Message",
                resourceUri: inboxUri,
                readOnly: true,
                sidebar: false,
              },
            ],
            // Rows name a page of their own app without its slug; anything else is dropped.
            rows: [
              {
                id: "compose",
                title: "Compose",
                collection: "Mail",
                action: "create",
                pageTool: "mcp-apps-inbox.list_inbox",
                arguments: { mode: "compose" },
              },
              {
                collection: "Mail",
                id: "m1",
                title: "Hello",
                subtitle: "Ada",
                pageTool: "mcp-apps-inbox.read_message",
                arguments: { id: "m1" },
              },
            ],
          },
          {
            id: "items",
            pages: [
              {
                pageTool: "items.show_items",
                title: "Items",
                resourceUri: itemsUri,
                readOnly: true,
                sidebar: true,
              },
              {
                pageTool: "items.show_item",
                title: "show_item",
                resourceUri: itemsUri,
                readOnly: true,
                sidebar: false,
              },
            ],
            rows: [],
          },
        ],
      });
      assert.deepStrictEqual(
        fake.requests.filter((request) => request.method === "tools/list").map((r) => r.params),
        [{}, { cursor: "2" }, { cursor: "4" }],
      );
      assert.deepStrictEqual(
        fake.requests.filter((request) => request.method === "tools/call").map((r) => r.params),
        [{ name: "mcp-apps-inbox.list_items", arguments: {} }],
      );
      assert.isTrue(fake.requests.every((r) => r.authorization === "Bearer env-token"));

      // McpClient keeps app-only tools, so an app can call its own operations.
      const source = yield* pages.source("mcp-apps-inbox.list_inbox");
      assert.deepStrictEqual((yield* source.findTool("mcp-apps-inbox.mark_read"))?._meta, {
        ui: { resourceUri: inboxUri, visibility: ["app"] },
      });
      assert.isUndefined(yield* source.findTool("items.show_item"));
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("reads event-stream replies", () => {
    const fake = makeFakeExecutor({ apps: [items], stream: true });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list();
      assert.strictEqual(state._tag, "ready");
      assert.deepStrictEqual(state._tag === "ready" ? state.apps.map((app) => app.id) : [], [
        "items",
      ]);
      const opened = yield* pages.open({ pageTool: "items.show_items", arguments: {} });
      assert.deepStrictEqual(plain(opened.toolCall.result), {
        content: [{ type: "text", text: '{"items":[{"id":"1","text":"milk"}]}' }],
        structuredContent: { items: [{ id: "1", text: "milk" }] },
      });
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("auth denial is final until asked again", () => {
    const fake = makeFakeExecutor({ apps: [items], status: 401 });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list();
      assert.strictEqual(state._tag, "denied");
      assert.strictEqual(fake.requests.length, 1);
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "items.show_items", arguments: {} })),
        "unauthorized",
      );
      assert.strictEqual(fake.requests.length, 2);
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("sends only the OAuth bearer while signed in and stops after sign-out", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    let token: string | undefined = "signed-in-token";
    const oauth = Layer.mock(McpClientOAuth.McpClientOAuth)({
      holdsToken: () => Effect.sync(() => token !== undefined),
      accessToken: () => Effect.sync(() => token),
    });
    const carriesToken = (from: number) =>
      fake.requests.slice(from).some((r) => r.authorization?.includes("signed-in-token"));
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list();
      assert.isAbove(fake.requests.length, 0);
      for (const request of fake.requests) {
        assert.deepStrictEqual(
          Object.keys(request.headers).filter((key) => key.toLowerCase() === "authorization"),
          ["authorization"],
        );
        assert.strictEqual(request.authorization, "Bearer signed-in-token");
      }
      const signedOut = fake.requests.length;
      token = undefined;
      yield* pages.list();
      assert.isAbove(fake.requests.length, signedOut);
      assert.isFalse(carriesToken(signedOut));
    }).pipe(withToken, Effect.provide(pagesLayer(fake).pipe(Layer.provide(oauth))));
  });

  it.effect("rotates tokens without aborting a request already using the old connection", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fake = makeFakeExecutor({ apps: [items] });
      let token = "first-token";
      const oauth = Layer.mock(McpClientOAuth.McpClientOAuth)({
        holdsToken: () => Effect.succeed(true),
        accessToken: () => Effect.sync(() => token),
      });
      const client = fake.client.pipe(
        HttpClient.transform((response, request) => {
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          return body.includes('"method":"resources/read"')
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(response),
              )
            : response;
        }),
      );
      yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        const server = yield* pages.resolveActiveServer;
        assert.isDefined(server);
        const onRotation = yield* pages.watchCatalog(server);
        const source = yield* pages.source("items.show_items");
        const reading = yield* source
          .readResource(pageUri("items", "ui://items/list.html"))
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        token = "rotated-token";
        yield* source.callTool("items.show_item", { id: "1" });
        yield* onRotation;
        // A listener whose handshake started before rotation must reconnect too.
        const lateRotation = yield* pages.watchCatalog(server);
        yield* lateRotation;
        yield* Deferred.succeed(release, undefined);
        const resource = yield* Fiber.join(reading);
        assert.lengthOf(resource.contents, 1);
        assert.deepStrictEqual(
          fake.requests
            .filter((request) => request.method === "initialize")
            .map((request) => request.authorization),
          ["Bearer first-token", "Bearer rotated-token"],
        );
      }).pipe(
        withToken,
        Effect.provide(pagesLayer({ ...fake, client }).pipe(Layer.provide(oauth))),
      );
    }),
  );

  it.effect("rebuilds an expired session once and sends the call once", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list();
      fake.expireSessions();
      const source = yield* pages.source("items.show_items");
      yield* source.callTool("items.show_item", { id: "1" });
      assert.deepStrictEqual(
        fake.requests.map((request) => [request.method, request.session]),
        [
          ["initialize", undefined],
          ["notifications/initialized", "session-1"],
          ["tools/list", "session-1"],
          ["tools/call", "session-1"],
          ["initialize", undefined],
          ["notifications/initialized", "session-2"],
          ["tools/call", "session-2"],
        ],
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("opens a page into a content-addressed document", () => {
    const fake = makeFakeExecutor({ apps: [inbox, items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const open = (pageTool: string, args: Record<string, unknown> = {}) =>
        pages.open({ pageTool, arguments: args }).pipe(
          Effect.map((opened) => ({
            ...opened,
            document: readMcpAppReference(opened.document)!,
          })),
        );

      const server = yield* pages.resolveActiveServer;
      assert.isDefined(server);
      yield* Effect.asVoid(pages.watchCatalog(server));
      const first = yield* open("items.show_item", { id: "1" });
      const encoded = yield* encodeOpenedPage(first);
      expect(encoded).toMatchObject({
        toolCall: {
          tool: { name: "items.show_item" },
          arguments: { id: "1" },
          result: {
            content: [{ type: "text", text: '{"items":[{"id":"1","text":"milk"}]}' }],
            structuredContent: { items: [{ id: "1", text: "milk" }] },
          },
        },
      });
      assert.match(
        first.document.attachmentId,
        /^mcp-app-pages-[0-9a-f]{12}-[0-9a-f]{12}-[0-9a-f-]{36}-html$/,
      );
      assert.strictEqual(first.document.server, "executor");
      assert.strictEqual(first.document.tool, "items.show_item");
      assert.strictEqual(first.document.prefersBorder, true);
      const stored = yield* fileSystem.readFileString(
        path.join(config.attachmentsDir, `${first.document.attachmentId}.html`),
      );
      assert.include(stored, '<ul id="items"></ul>');

      yield* pages.open({
        pageTool: "items.show_items",
        arguments: {},
        reuseCatalog: "fresh-read-only",
      });
      const before = fake.requests.length;
      const warm = yield* pages.open({
        pageTool: "items.show_item",
        arguments: { id: "2" },
        reuseCatalog: true,
      });
      assert.deepEqual(
        fake.requests.slice(before).map((r) => r.method),
        ["tools/call"],
      );
      assert.deepEqual(warm.toolCall.result.structuredContent, {
        items: [{ id: "2", text: "milk" }],
      });
      const beforeSibling = fake.requests.length;
      const sibling = yield* pages.open({
        pageTool: "items.show_items",
        arguments: {},
        reuseCatalog: true,
      });
      assert.deepEqual(
        fake.requests.slice(beforeSibling).map((r) => r.method),
        ["tools/call"],
      );
      assert.deepEqual(readMcpAppReference(sibling.document), {
        ...first.document,
        tool: "items.show_items",
      });
      yield* TestClock.adjust("61 seconds");
      assert.isTrue((yield* pages.knownReads("executor")).has("items.show_item"));

      yield* pages.notifyCatalogChanged;
      assert.isFalse((yield* pages.knownReads("executor")).has("items.show_item"));
      const afterChange = fake.requests.length;
      const again = yield* pages.open({
        pageTool: "items.show_item",
        arguments: { id: "2" },
        reuseCatalog: true,
      });
      assert.includeMembers(
        fake.requests.slice(afterChange).map((r) => r.method),
        ["tools/list", "resources/read"],
      );
      assert.strictEqual(
        readMcpAppReference(again.document)?.attachmentId,
        first.document.attachmentId,
      );

      const clear = {
        name: "clear",
        readOnly: false,
        visibility: ["app"] as const,
        uri: "ui://items/list.html",
        value: () => ({ items: [] }),
      };
      fake.deploy([
        inbox,
        {
          ...items,
          tools: [...items.tools, clear].map((tool) => ({
            ...tool,
            readOnly: tool.name === "show_item" ? false : tool.readOnly,
            uri: "ui://items/redeployed.html",
          })),
          pages: { "ui://items/redeployed.html": "<ol></ol>" },
        },
      ]);
      // The sidebar may still advertise the previous read-only version of this now-writable page.
      const beforeHover = fake.requests.length;
      assert.strictEqual(
        yield* reason(
          pages.open({
            pageTool: "items.show_item",
            arguments: { id: "1" },
            reuseCatalog: "fresh-read-only",
          }),
        ),
        "not-a-page",
      );
      assert.isFalse(fake.requests.slice(beforeHover).some((r) => r.method === "tools/call"));
      const redeployed = yield* open("items.show_item", { id: "1" });
      assert.notStrictEqual(redeployed.document.attachmentId, first.document.attachmentId);
      // The redeployed document can call a tool the earlier listing lacked.
      const redeployedSource = yield* pages.source("items.show_item");
      yield* redeployedSource.callTool("items.clear", {});

      assert.isTrue(yield* pages.documentAllowed(first.document.attachmentId));
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "mcp-apps-inbox.mark_read", arguments: {} })),
        "not-a-page",
      );
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "items.gone", arguments: {} })),
        "not-a-page",
      );

      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ mcpAppPages: { hidden: ["items", "mcp-apps-inbox"] } });
      assert.strictEqual(yield* reason(open("items.show_items")), "app-hidden");
      assert.strictEqual(yield* reason(pages.source("items.show_items")), "app-hidden");
      assert.isFalse(yield* pages.documentAllowed(first.document.attachmentId));
      const hidden = yield* pages.list();
      // Hidden apps stay listed so they can be shown again, without rows.
      assert.deepStrictEqual(
        hidden._tag === "ready" ? hidden.apps.map((app) => [app.id, app.rows]) : [],
        [
          ["mcp-apps-inbox", []],
          ["items", []],
        ],
      );

      yield* settings.updateSettings({ mcpAppPages: { hidden: [], server: "" } });
      assert.deepStrictEqual(yield* pages.list(), { _tag: "off" });
      assert.strictEqual(yield* reason(open("items.show_items")), "pages-off");
      assert.isFalse(yield* pages.documentAllowed(first.document.attachmentId));
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("closes the MCP session cleanly when the layer scope shuts down", () =>
    Effect.gen(function* () {
      const fake = makeFakeExecutor({ apps: [items] });
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(pagesLayer(fake), scope).pipe(withToken);
      const pages = Context.get(context, McpAppPages.McpAppPages);
      yield* pages.list().pipe(withToken);
      assert.deepStrictEqual(fake.closedSessions, []);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(fake.closedSessions, ["session-1"]);
    }),
  );

  it.effect("revokes cached documents when resolved credentials or server address change", () => {
    const atServer = (HOST: string, TOKEN: string) =>
      Effect.provideService(HostProcess.Environment, { HOST, TOKEN });
    const fake = makeFakeExecutor({ apps: [items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        mcpServers: {
          executor: {
            enabled: false,
            transport: {
              type: "http",
              url: "https://${HOST}/mcp",
              headers: [{ name: "Authorization", value: "Bearer ${TOKEN}", sensitive: false }],
            },
          },
        },
      });
      const opened = yield* pages.open({ pageTool: "items.show_items", arguments: {} });
      const allowed = pages.documentAllowed(readMcpAppReference(opened.document)!.attachmentId);
      assert.isTrue(yield* allowed);
      assert.isFalse(yield* allowed.pipe(atServer("executor.test", "rotated")));
      assert.isFalse(yield* allowed.pipe(atServer("other.test", "original")));
    }).pipe(atServer("executor.test", "original"), Effect.provide(pagesLayer(fake)));
  });

  it.effect("uses only listed tools and read hints even when Executor advertises call", () => {
    const cases = projectOnly();
    const fake = makeFakeExecutor({
      apps: [
        {
          ...cases,
          slug: "property-base",
          tools: [
            ...cases.tools,
            { name: "show_property", readOnly: true, uri: CASES_URI, value: () => ({}) },
            {
              name: "cases.list",
              readOnly: true,
              visibility: ["app"],
              uri: CASES_URI,
              value: (args) => ({ items: [args] }),
            },
          ],
        },
        {
          slug: "",
          tools: [{ name: "call", readOnly: false, uri: CASES_URI, value: () => ({}) }],
          pages: {},
        },
      ],
    });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const source = yield* pages.source("property-base.show_case");
      const reads = yield* pages.knownReads("executor");
      assert.isTrue(reads.has("property-base.cases.list"));
      assert.isFalse(reads.has("property-base.cases.get"));
      for (const name of ["property-base.cases.get", "call"]) {
        assert.strictEqual(yield* reason(source.callTool(name, {})), "tool-not-callable");
      }
      const result = yield* source.callTool("property-base.cases.list", { state: "open" });
      assert.deepStrictEqual(plain(result.structuredContent), { items: [{ state: "open" }] });
      assert.deepStrictEqual(
        fake.requests.filter((r) => r.method === "tools/call").map((r) => r.params.name),
        ["property-base.cases.list"],
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("refreshes cached tools after TTL so removed tools cannot stay callable", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list();
      const before = yield* pages.source("items.show_items");
      yield* before.callTool("items.show_item", { id: "1" });

      // Remove show_item on the server.
      fake.deploy([
        {
          ...items,
          tools: items.tools.filter((tool) => tool.name !== "show_item"),
        },
      ]);

      // Advance past the 60s tools cache TTL so source() refreshes tools/list.
      yield* TestClock.adjust("61 seconds");
      const after = yield* pages.source("items.show_items");
      assert.strictEqual(
        yield* reason(after.callTool("items.show_item", { id: "1" })),
        "tool-not-callable",
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("times out a stalled MCP handshake and a stalled OAuth lookup", () =>
    Effect.gen(function* () {
      const fake = makeFakeExecutor({ apps: [items] });
      const httpEntered = yield* Deferred.make<void>();
      const stalledClient = HttpClient.make(() =>
        Deferred.succeed(httpEntered, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const fiber = yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        return yield* reason(pages.open({ pageTool: "items.show_items", arguments: {} }));
      }).pipe(
        withToken,
        Effect.provide(pagesLayer({ ...fake, client: stalledClient })),
        Effect.forkChild,
      );
      yield* Deferred.await(httpEntered);
      yield* TestClock.adjust("31 seconds");
      assert.strictEqual(yield* Fiber.join(fiber), "request-failed");

      const oauthEntered = yield* Deferred.make<void>();
      const stalledOauth = Layer.mock(McpClientOAuth.McpClientOAuth)({
        holdsToken: () => Effect.succeed(true),
        accessToken: () =>
          Deferred.succeed(oauthEntered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const oauthFiber = yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        return yield* reason(pages.open({ pageTool: "items.show_items", arguments: {} }));
      }).pipe(
        withToken,
        Effect.provide(pagesLayer(fake).pipe(Layer.provide(stalledOauth))),
        Effect.forkChild,
      );
      yield* Deferred.await(oauthEntered);
      yield* TestClock.adjust("31 seconds");
      assert.strictEqual(yield* Fiber.join(oauthFiber), "request-failed");
    }),
  );

  it.effect("allows sibling tools and ui resources on non-namespaced standard MCP servers", () => {
    const standardServer = {
      slug: "",
      tools: [
        {
          name: "show_dashboard",
          title: "Dashboard",
          readOnly: true,
          uri: "ui://dashboard/index.html",
          value: () => ({ ok: true }),
        },
        {
          name: "save_item",
          readOnly: false,
          visibility: ["app"] as const,
          uri: "ui://dashboard/index.html",
          value: (args: Readonly<Record<string, unknown>>) => ({ saved: args.id }),
        },
      ],
      pages: { "ui://dashboard/index.html": "<!doctype html><main>Dashboard</main>" },
    };
    const fake = makeFakeExecutor({ apps: [standardServer] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const source = yield* pages.source("show_dashboard");
      assert.isDefined(yield* source.findTool("show_dashboard"));
      assert.isDefined(yield* source.findTool("save_item"));
      const called = yield* source.callTool("save_item", { id: "42" });
      assert.deepStrictEqual(plain(called.structuredContent), { saved: "42" });
      const resource = yield* source.readResource("ui://dashboard/index.html");
      assert.lengthOf(resource.contents, 1);
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });
});
