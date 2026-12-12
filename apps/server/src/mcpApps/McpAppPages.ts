// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  McpAppRequestError,
  mcpServerVariableRecord,
  type McpAppListPagesInput,
  type McpAppOpenPageInput,
  type McpAppPageOpened,
  type McpAppPageRow,
  type McpAppPagesApp,
  type McpAppPagesChangedEvent,
  type McpAppPagesState,
  type McpServerConfig,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import { unwrapExecutorCall } from "@t3tools/issue-tracker-executor/server/ExecutorMcp";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { mcpAppToolResourceUri, pageAppId } from "@t3tools/shared/mcpApp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { MCP_APP_PAGE_ATTACHMENT_PREFIX } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import { expandServerTransport as sharedExpandServerTransport } from "../mcp/mcpEnvironmentReferences.ts";
import * as ServerSettings from "../serverSettings.ts";
import { snapshotMcpApp } from "./McpAppSnapshot.ts";

export interface McpAppSource {
  readonly listTools: Effect.Effect<
    ReadonlyArray<ProviderAdapter.ProviderAdapterV2McpTool>,
    McpAppRequestError
  >;
  readonly callTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2McpCallToolResult, McpAppRequestError>;
  readonly readResource: (
    uri: string,
  ) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, McpAppRequestError>;
  readonly gatewayCallable?: (name: string) => boolean;
}

export interface McpAppPagesResolvedServer {
  readonly name: string;
  readonly fingerprint: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export class McpAppPages extends Context.Service<
  McpAppPages,
  {
    readonly list: (input?: McpAppListPagesInput) => Effect.Effect<McpAppPagesState>;
    readonly open: (
      input: McpAppOpenPageInput,
    ) => Effect.Effect<McpAppPageOpened, McpAppRequestError>;
    readonly source: (pageTool: string) => Effect.Effect<McpAppSource, McpAppRequestError>;
    readonly documentAllowed: (attachmentId: string) => Effect.Effect<boolean>;
    readonly notifyChanged: (app?: string) => Effect.Effect<void>;
    readonly notifyCatalogChanged: Effect.Effect<void>;
    readonly subscribeChanges: Stream.Stream<McpAppPagesChangedEvent>;
    readonly activeSubscriberCount: Effect.Effect<number>;
    readonly activeSubscriberChanges: Stream.Stream<number>;
    readonly resolveActiveServer: Effect.Effect<McpAppPagesResolvedServer | undefined>;
    readonly activeServer: Effect.Effect<
      | { readonly url: string; readonly fingerprint: string; readonly hidden: ReadonlySet<string> }
      | undefined
    >;
    readonly callServerTool: (
      name: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2McpCallToolResult, McpAppRequestError>;
  }
>()("t3/mcpApps/McpAppPages") {}

export const PAGE_DOCUMENT_PREFIX = MCP_APP_PAGE_ATTACHMENT_PREFIX;
const TIMEOUT = "30 seconds";
const TOOLS_CACHE_TTL_MS = 60_000;
const GATEWAY_TOOL = "call";
const APP_SLUG = /^[A-Za-z0-9][\w-]*$/u;
const TOOL_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u;
const PROJECT_FIELDS = ["app", "desk", "key"] as const;

const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
const pageSegment = (server: PagesServer, appId: string) =>
  `${PAGE_DOCUMENT_PREFIX}${server.key}-${shortHash(appId)}`;
const encodeTool = Schema.encodeSync(McpSchema.Tool);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Predicate.isObject(v) && !Array.isArray(v);
const requiredNames = (schema: Record<string, unknown>): ReadonlyArray<unknown> =>
  Array.isArray(schema.required) ? schema.required : [];

const pageUriOf = (tool: McpSchema.Tool) => {
  const visibility =
    Predicate.isObject(tool._meta) && Predicate.isObject(tool._meta.ui)
      ? tool._meta.ui.visibility
      : undefined;
  return !Array.isArray(visibility) || visibility.includes("model")
    ? mcpAppToolResourceUri(tool._meta)
    : undefined;
};

const requiresNothing = (schema: unknown) =>
  !Predicate.isObject(schema) || !Array.isArray(schema.required) || schema.required.length === 0;

const acceptsProject = (schema: unknown) => {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return false;
  if (requiredNames(schema).some((name) => name !== "project")) return false;
  const project = schema.properties.project;
  if (!isPlainObject(project) || project.type !== "object" || !isPlainObject(project.properties)) {
    return false;
  }
  const fields = project.properties;
  return (
    requiredNames(project).every((name) => PROJECT_FIELDS.some((field) => field === name)) &&
    PROJECT_FIELDS.every((field) => {
      const spec = fields[field];
      return (
        isPlainObject(spec) &&
        spec.type === "string" &&
        spec.enum === undefined &&
        spec.const === undefined
      );
    })
  );
};

const toolTitle = (tool: McpSchema.Tool) =>
  tool.title ??
  (Predicate.isObject(tool.annotations) && typeof tool.annotations.title === "string"
    ? tool.annotations.title
    : tool.name.slice(tool.name.indexOf(".") + 1));

const decodeListItems = Schema.decodeUnknownOption(
  Schema.Struct({ items: Schema.Array(Schema.Unknown) }),
);
const decodeListItem = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.Trimmed.check(Schema.isNonEmpty()),
    title: Schema.String,
    subtitle: Schema.optionalKey(Schema.String),
    tool: Schema.String,
    arguments: Schema.Record(Schema.String, Schema.Unknown),
  }),
);

function pageCatalog(tools: ReadonlyArray<McpSchema.Tool>, hidden: ReadonlySet<string>) {
  const apps = new Map<
    string,
    { id: string; pages: Array<McpAppPagesApp["pages"][number]>; projectTool?: string }
  >();
  const rowTools = new Map<string, McpSchema.Tool>();
  for (const tool of tools) {
    const id = pageAppId(tool.name);
    if (tool.name === `${id}.list_items` && !hidden.has(id) && !rowTools.has(id)) {
      rowTools.set(id, tool);
    }
    const resourceUri = pageUriOf(tool);
    if (resourceUri === undefined) continue;
    const app = apps.get(id) ?? { id, pages: [] };
    apps.set(id, app);
    if (
      !hidden.has(id) &&
      (!app.projectTool || tool.name < app.projectTool) &&
      acceptsProject(tool.inputSchema)
    ) {
      app.projectTool = tool.name;
    }
    app.pages.push({
      pageTool: tool.name,
      title: toolTitle(tool),
      resourceUri,
      sidebar: requiresNothing(tool.inputSchema),
    });
  }
  return { apps: [...apps.values()], rowTools };
}

function pageRows(app: Pick<McpAppPagesApp, "id" | "pages">, content: unknown) {
  const listed = Option.getOrUndefined(decodeListItems(content));
  if (!listed) return [];
  const pageTools = new Set(app.pages.map((page) => page.pageTool));
  return listed.items.flatMap((raw): ReadonlyArray<McpAppPageRow> => {
    const row = Option.getOrUndefined(decodeListItem(raw));
    if (!row) return [];
    const { tool, ...item } = row;
    const pageTool = `${app.id}.${tool}`;
    return pageTools.has(pageTool) ? [{ ...item, pageTool }] : [];
  });
}

interface PagesServer {
  readonly name: string;
  readonly config: McpServerConfig & { readonly transport: { readonly type: "http" } };
  readonly ready: ResolvedMcpServer | undefined;
  readonly missing: ReadonlyArray<string>;
  readonly fingerprint: string;
  readonly key: string;
  readonly hidden: ReadonlySet<string>;
}

interface LiveConnection {
  readonly fingerprint: string;
  readonly resolved: ResolvedMcpServer;
  readonly client: McpClient.McpClient;
  readonly token: string | undefined;
  tools: ReadonlyArray<McpSchema.Tool> | undefined;
  toolsFetchedAt: number | undefined;
}

const reasonOf = (cause: unknown) =>
  McpClientError.isMcpClientError(cause) ? cause.reason : undefined;
const isAuthDenial = (cause: unknown) => {
  const r = reasonOf(cause);
  return r?._tag === "HttpError" && (r.status === 401 || r.status === 403);
};
const isSessionEnd = (cause: unknown) => reasonOf(cause)?._tag === "ClosedError";
const isSessionExpired = (cause: unknown) => {
  const r = reasonOf(cause);
  return r?._tag === "ClosedError" && r.sessionExpired === true;
};

class ConnectionFailure extends Schema.TaggedError<ConnectionFailure>()(
  "McpAppPagesConnectionFailure",
  { cause: Schema.Defect(), token: Schema.UndefinedOr(Schema.String) },
) {}

const toCallResult = (
  result: McpSchema.CallToolResult,
): ProviderAdapter.ProviderAdapterV2McpCallToolResult => ({
  content: result.content,
  ...(result.structuredContent !== undefined
    ? { structuredContent: result.structuredContent }
    : {}),
  ...(result.isError !== undefined ? { isError: result.isError } : {}),
  ...(result._meta !== undefined ? { _meta: result._meta } : {}),
});

const gatewayPathOf = (appId: string, name: string) => {
  const rest = name.slice(appId.length + 1);
  return APP_SLUG.test(appId) && TOOL_PATH.test(rest)
    ? `tools[${JSON.stringify(appId)}].${rest}`
    : undefined;
};

const fromGateway = (
  name: string,
  result: McpSchema.CallToolResult,
): ProviderAdapter.ProviderAdapterV2McpCallToolResult => {
  if (result.isError === true) return toCallResult(result);
  const unwrapped = unwrapExecutorCall(name, result.structuredContent);
  if (!unwrapped.ok) {
    const rawMsg = Predicate.isObject(unwrapped.error) ? unwrapped.error["message"] : undefined;
    const text =
      unwrapped.message ??
      (typeof rawMsg === "string" ? rawMsg : `Executor could not run ${name}.`);
    return { content: [{ type: "text", text }], isError: true };
  }
  return {
    content:
      unwrapped.value === undefined ? [] : [{ type: "text", text: encodeJson(unwrapped.value) }],
    ...(unwrapped.value !== undefined ? { structuredContent: unwrapped.value } : {}),
    isError: false,
  };
};

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const connecting = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.sliding<McpAppPagesChangedEvent>({ capacity: 64 });
  const activeSubscribers = yield* SubscriptionRef.make(0);
  let live: LiveConnection | undefined;

  const fail = (reason: McpAppRequestError["reason"], cause?: unknown) =>
    new McpAppRequestError({ reason, ...(cause === undefined ? {} : { cause }) });

  const withTimeout =
    <A, E, R>(message: string) =>
    (effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: TIMEOUT,
          orElse: () => Effect.fail(fail("request-failed", new Error(message))),
        }),
      );

  const currentServer = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    const name = current?.mcpAppPages.server ?? "";
    const entry = name === "" ? undefined : current?.mcpServers[name];
    if (!current || !entry || entry.transport.type !== "http") return undefined;
    const httpEntry = entry as PagesServer["config"];
    const { ready, missing } = yield* sharedExpandServerTransport(
      name,
      httpEntry.transport,
      spawner,
    );
    const credentialKey =
      ready?.transport.type === "http"
        ? encodeJson(
            Object.entries(mcpServerVariableRecord(ready.transport.headers))
              .map(([k, v]) => [k.toLowerCase(), v] as const)
              .toSorted(([a], [b]) => a.localeCompare(b)),
          )
        : encodeJson(httpEntry.transport.headers);
    return {
      name,
      config: httpEntry,
      ready,
      missing,
      fingerprint: encodeJson([name, httpEntry.transport, credentialKey]),
      key: shortHash(`${name}\u0000${httpEntry.transport.url}\u0000${credentialKey}`),
      hidden: new Set(current.mcpAppPages.hidden),
    } satisfies PagesServer;
  });

  const tokenFor = Effect.fn("McpAppPages.tokenFor")(function* (
    server: ResolvedMcpServer,
    refusedToken: string | undefined,
  ) {
    if (Option.isNone(oauth)) return undefined;
    const held = yield* oauth.value
      .holdsToken(server)
      .pipe(withTimeout("Timed out checking sign-in for the app server."));
    if (!held) return undefined;
    // A refresh it starts must finish and save so a rotated token is never lost.
    const fiber = yield* oauth.value
      .accessToken(server, refusedToken)
      .pipe(Effect.uninterruptible, Effect.forkDetach);
    return yield* Fiber.join(fiber).pipe(
      withTimeout("Timed out refreshing sign-in for the app server."),
    );
  });

  const resolveConnection = Effect.fn("McpAppPages.resolveConnection")(function* (
    server: PagesServer,
    refusedToken: string | undefined,
  ) {
    if (!server.ready || server.ready.transport.type !== "http") {
      return yield* fail(
        "request-failed",
        new Error(`Set ${server.missing.join(", ")} for the app server.`),
      );
    }
    const token = yield* tokenFor(server.ready, refusedToken);
    const baseHeaders = mcpServerVariableRecord(server.ready.transport.headers);
    const headers =
      token === undefined
        ? baseHeaders
        : {
            ...Object.fromEntries(
              Object.entries(baseHeaders).filter(([k]) => k.toLowerCase() !== "authorization"),
            ),
            authorization: `Bearer ${token}`,
          };
    return { resolved: server.ready, url: server.ready.transport.url, headers, token };
  });

  let target:
    | { readonly server: PagesServer; readonly refusedToken: string | undefined }
    | undefined;
  const connections = yield* RcRef.make({
    idleTimeToLive: Infinity,
    acquire: Effect.gen(function* () {
      if (!target) return yield* Effect.die("No app pages connection requested.");
      const { server, refusedToken } = target;
      const resolved = yield* resolveConnection(server, refusedToken);
      const client = yield* McpClient.make({ name: "t3-code", version: "1.0.0" }).pipe(
        Effect.provideServiceEffect(
          McpClient.Transport,
          McpClient.http({
            url: resolved.url,
            protocol: McpProtocol.v2025_11_25,
            headers: resolved.headers,
          }),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.mapError((cause) => new ConnectionFailure({ cause, token: resolved.token })),
        withTimeout("Timed out connecting to the app server."),
      );
      return (live = {
        fingerprint: server.fingerprint,
        resolved: resolved.resolved,
        client,
        token: resolved.token,
        tools: undefined,
        toolsFetchedAt: undefined,
      });
    }),
  });

  const invalidate = (connection?: LiveConnection) =>
    Effect.suspend(() => {
      if (connection !== undefined && live !== connection) return Effect.void;
      live = undefined;
      return RcRef.invalidate(connections);
    });
  yield* Effect.addFinalizer(() => invalidate());

  const acquire = Effect.fn("McpAppPages.acquire")(function* (
    server: PagesServer,
    refusedToken: string | undefined,
  ) {
    if (
      live &&
      live.fingerprint === server.fingerprint &&
      (refusedToken === undefined || live.token !== refusedToken) &&
      (yield* tokenFor(live.resolved, undefined)) === live.token
    ) {
      return yield* RcRef.get(connections);
    }
    if (live) yield* invalidate(live);
    target = { server, refusedToken };
    return yield* RcRef.get(connections);
  }, connecting.withPermits(1));

  const withConnection = <A>(
    server: PagesServer,
    use: (connection: LiveConnection) => Effect.Effect<A, McpClientError.McpClientError>,
  ): Effect.Effect<A, McpAppRequestError> => {
    const attempt = (
      retried: boolean,
      refusedToken: string | undefined,
    ): Effect.Effect<A, McpAppRequestError> =>
      acquire(server, refusedToken).pipe(
        Effect.flatMap((connection) =>
          use(connection).pipe(
            Effect.catch((cause) =>
              (isSessionEnd(cause) || isAuthDenial(cause)
                ? invalidate(connection).pipe(connecting.withPermits(1))
                : Effect.void
              ).pipe(
                Effect.andThen(
                  Effect.fail(new ConnectionFailure({ cause, token: connection.token })),
                ),
              ),
            ),
          ),
        ),
        Effect.scoped,
        Effect.catch((error) => {
          if (error._tag === "McpAppRequestError") return Effect.fail(error);
          const denied = isAuthDenial(error.cause);
          if (
            !retried &&
            (isSessionExpired(error.cause) || (denied && error.token !== undefined))
          ) {
            return attempt(true, denied ? error.token : undefined);
          }
          return Effect.fail(fail(denied ? "unauthorized" : "request-failed", error.cause));
        }),
      );
    return attempt(false, undefined);
  };

  const listTools = Effect.fn("McpAppPages.listTools")(function* (connection: LiveConnection) {
    const tools = yield* connection.client.listTools({ timeout: TIMEOUT });
    connection.tools = tools;
    connection.toolsFetchedAt = yield* Clock.currentTimeMillis;
    return tools;
  });

  const cachedTools = Effect.fn("McpAppPages.cachedTools")(function* (connection: LiveConnection) {
    const now = yield* Clock.currentTimeMillis;
    return connection.toolsFetchedAt !== undefined &&
      now - connection.toolsFetchedAt < TOOLS_CACHE_TTL_MS
      ? connection.tools
      : undefined;
  });

  const findTool = (server: PagesServer, name: string, fresh = false) =>
    withConnection(server, (connection) =>
      Effect.gen(function* () {
        const snapshot = fresh ? undefined : yield* cachedTools(connection);
        const cached = snapshot?.find((tool) => tool.name === name);
        if (snapshot && cached) return { tool: cached, tools: snapshot };
        const tools = yield* listTools(connection);
        return { tool: tools.find((tool) => tool.name === name), tools };
      }),
    );

  const callTool = (server: PagesServer, tool: McpSchema.Tool, args: Record<string, unknown>) =>
    withConnection(server, (connection) =>
      connection.client.callTool({ tool, arguments: args }, { timeout: TIMEOUT }),
    );

  const resolvePage = Effect.fn("McpAppPages.resolvePage")(function* (
    pageTool: string,
    fresh = false,
  ) {
    const server = yield* currentServer;
    if (!server) return yield* fail("pages-off");
    const appId = pageAppId(pageTool);
    if (server.hidden.has(appId)) return yield* fail("app-hidden");
    const { tool, tools } = yield* findTool(server, pageTool, fresh);
    const resourceUri = tool ? pageUriOf(tool) : undefined;
    if (!tool || !resourceUri) return yield* fail("not-a-page");
    return { server, appId, tool, tools, resourceUri };
  });

  const dropToolCache = Effect.sync(() => {
    if (live) live.toolsFetchedAt = undefined;
  });

  return McpAppPages.of({
    list: Effect.fn("McpAppPages.list")(function* (input: McpAppListPagesInput = {}) {
      const server = yield* currentServer;
      if (!server) return { _tag: "off" } as const;
      const requested = input.rowApps && new Set(input.rowApps);
      return yield* withConnection(server, (connection) =>
        requested?.size
          ? cachedTools(connection).pipe(
              Effect.filterOrElse(Predicate.isNotUndefined, () => listTools(connection)),
            )
          : listTools(connection),
      ).pipe(
        Effect.flatMap((tools) => {
          const { apps, rowTools } = pageCatalog(tools, server.hidden);
          return Effect.forEach(
            apps,
            (app) => {
              const tool = rowTools.get(app.id);
              if (!tool || (requested && !requested.has(app.id))) {
                return Effect.succeed({ ...app, rows: [] });
              }
              return callTool(server, tool, {}).pipe(
                Effect.map((result) => ({
                  ...app,
                  rows: result.isError ? [] : pageRows(app, result.structuredContent),
                })),
                Effect.catch((cause) =>
                  Effect.logWarning("An app's rows could not be listed.", {
                    appId: app.id,
                    cause,
                  }).pipe(Effect.as({ ...app, rows: [] })),
                ),
              );
            },
            { concurrency: 4 },
          ).pipe(
            Effect.map((listed): McpAppPagesState => ({
              _tag: "ready",
              server: server.name,
              apps: listed,
              ...(requested
                ? {
                    rowApps: apps
                      .map(({ id }) => id)
                      .filter((id) => rowTools.has(id) && !requested.has(id)),
                  }
                : {}),
            })),
          );
        }),
        Effect.catch((error): Effect.Effect<McpAppPagesState> =>
          Effect.succeed({
            _tag: error.reason === "unauthorized" ? "denied" : "unreachable",
            server: server.name,
            detail:
              error.cause instanceof Error && !McpClientError.isMcpClientError(error.cause)
                ? error.cause.message
                : error.message,
          }),
        ),
      );
    }),

    open: Effect.fn("McpAppPages.open")(function* (input) {
      const page = yield* resolvePage(input.pageTool, true);
      const [contents, result] = yield* Effect.all(
        [
          withConnection(page.server, (connection) =>
            connection.client.readResource({ uri: page.resourceUri }, { timeout: TIMEOUT }),
          ),
          callTool(page.server, page.tool, input.arguments),
        ],
        { concurrency: 2 },
      );
      const document = yield* snapshotMcpApp({
        attachmentsDir: config.attachmentsDir,
        pageSegment: pageSegment(page.server, page.appId),
        server: page.server.name,
        tool: page.tool.name,
        resourceUri: page.resourceUri,
        contents: contents.contents,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.mapError((cause) => fail("request-failed", cause)),
      );
      if (!document) return yield* fail("unsupported-content");
      return { document, toolCall: { arguments: input.arguments, result: toCallResult(result) } };
    }),

    source: Effect.fn("McpAppPages.source")(function* (pageTool) {
      const { server, appId, tools, resourceUri } = yield* resolvePage(pageTool);
      const namespaced = pageTool.indexOf(".") > 0;
      const inApp = (name: string) => !namespaced || pageAppId(name) === appId;
      const appPageUris = new Set(
        tools.flatMap((t) => {
          const uri = inApp(t.name) ? mcpAppToolResourceUri(t._meta) : undefined;
          return uri ? [uri] : [];
        }),
      ).add(resourceUri);
      const gateway = namespaced ? tools.find((t) => t.name === GATEWAY_TOOL) : undefined;
      return {
        listTools: Effect.succeed(tools.filter((t) => inApp(t.name)).map((t) => encodeTool(t))),
        gatewayCallable: (name) =>
          gateway !== undefined && inApp(name) && gatewayPathOf(appId, name) !== undefined,
        callTool: Effect.fn("McpAppPages.source.callTool")(function* (name, args) {
          if (!inApp(name)) return yield* fail("tool-not-callable");
          const tool = tools.find((t) => t.name === name);
          if (tool) return toCallResult(yield* callTool(server, tool, args));
          const path = gatewayPathOf(appId, name);
          if (!gateway || !path) return yield* fail("tool-not-callable");
          return fromGateway(
            name,
            yield* callTool(server, gateway, { calls: { path, input: args } }),
          );
        }),
        readResource: (uri) =>
          appPageUris.has(uri) ||
          (namespaced ? uri.startsWith(`ui://${appId}/`) : uri.startsWith("ui://"))
            ? withConnection(server, (c) => c.client.readResource({ uri }, { timeout: TIMEOUT }))
            : Effect.fail(fail("not-a-page")),
      } satisfies McpAppSource;
    }),

    documentAllowed: Effect.fn("McpAppPages.documentAllowed")(function* (attachmentId) {
      const server = yield* currentServer;
      return (
        server !== undefined &&
        attachmentId.startsWith(`${PAGE_DOCUMENT_PREFIX}${server.key}-`) &&
        ![...server.hidden].some((appId) =>
          attachmentId.startsWith(`${pageSegment(server, appId)}-`),
        )
      );
    }),

    notifyChanged: Effect.fn("McpAppPages.notifyChanged")(function* (app) {
      const trimmed = app?.trim();
      yield* dropToolCache;
      yield* PubSub.publish(changesPubSub, trimmed ? { app: trimmed } : {});
    }),

    notifyCatalogChanged: dropToolCache.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, { catalog: true })),
      Effect.asVoid,
    ),

    subscribeChanges: Stream.unwrap(
      Effect.acquireRelease(
        SubscriptionRef.update(activeSubscribers, (c) => c + 1),
        () => SubscriptionRef.update(activeSubscribers, (c) => Math.max(0, c - 1)),
      ).pipe(Effect.as(Stream.fromPubSub(changesPubSub))),
    ),
    activeSubscriberCount: SubscriptionRef.get(activeSubscribers),
    activeSubscriberChanges: SubscriptionRef.changes(activeSubscribers),

    resolveActiveServer: Effect.gen(function* () {
      const server = yield* currentServer;
      if (!server) return undefined;
      const resolved = yield* resolveConnection(server, undefined).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      return (
        resolved && {
          name: server.name,
          fingerprint: server.fingerprint,
          url: resolved.url,
          headers: resolved.headers,
        }
      );
    }),

    activeServer: currentServer.pipe(
      Effect.map(
        (server) =>
          server && {
            url:
              server.ready?.transport.type === "http"
                ? server.ready.transport.url
                : server.config.transport.url,
            fingerprint: server.fingerprint,
            hidden: server.hidden,
          },
      ),
    ),

    callServerTool: Effect.fn("McpAppPages.callServerTool")(function* (name, args) {
      const server = yield* currentServer;
      if (!server) return yield* fail("pages-off");
      const { tool } = yield* findTool(server, name);
      if (!tool) return yield* fail("tool-not-callable");
      return toCallResult(yield* callTool(server, tool, args));
    }),
  });
});

export const layer = Layer.effect(McpAppPages, make);
