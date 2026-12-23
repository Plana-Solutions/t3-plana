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
import {
  mcpAppToolResourceUri,
  mcpAppToolCallableByApp,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import type * as Scope from "effect/Scope";
import * as Equal from "effect/Equal";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as RcRef from "effect/RcRef";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { MCP_APP_PAGE_ATTACHMENT_PREFIX } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import {
  environmentReferenceNames,
  expandServerTransport as sharedExpandServerTransport,
} from "../mcp/mcpEnvironmentReferences.ts";
import * as ServerSettings from "../serverSettings.ts";
import { snapshotMcpApp } from "./McpAppSnapshot.ts";

/**
 * The MCP operations one app target may use, already bound to its server. A thread's comes from
 * its provider session; a page's from `McpAppPages`, which refuses hidden apps and other apps' tools.
 */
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
  /** True when `name` is an unlisted app tool reachable through Executor's gateway `call` tool. */
  readonly gatewayCallable?: (name: string) => boolean;
}

export interface McpAppPagesResolvedServer {
  readonly name: string;
  readonly fingerprint: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * App pages outside threads: the page-bearing tools of the `mcpServers` entry that
 * `mcpAppPages.server` names, over T3's own MCP connection to it.
 */
export class McpAppPages extends Context.Service<
  McpAppPages,
  {
    /** One `tools/list` snapshot plus each visible app's `list_items`. Never fails. */
    readonly list: (input?: McpAppListPagesInput) => Effect.Effect<McpAppPagesState>;
    /**
     * Calls the page's tool and snapshots its document. A tool result with `isError` is returned,
     * so the app can show it.
     */
    readonly open: (
      input: McpAppOpenPageInput,
    ) => Effect.Effect<McpAppPageOpened, McpAppRequestError>;
    /** The source `McpAppRequests` runs a page target against. */
    readonly source: (pageTool: string) => Effect.Effect<McpAppSource, McpAppRequestError>;
    /** Whether a page document may still be served: its server is current and its app shown. */
    readonly documentAllowed: (attachmentId: string) => Effect.Effect<boolean>;
    /** Notify connected clients that pages/rows for an app (or all apps) may have changed. */
    readonly notifyChanged: (app?: string) => Effect.Effect<void>;
    readonly knownReads: (server: string) => Effect.Effect<ReadonlySet<string>>;
    readonly watchCatalog: (
      server: McpAppPagesResolvedServer,
      listenStartedAt?: number,
    ) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
    readonly invalidateCatalog: Effect.Effect<void>;
    /** Drop discovery and tell clients to re-list without reopening their current frames. */
    readonly notifyCatalogChanged: Effect.Effect<void>;
    /** Live stream of `pagesChanged` invalidations for connected clients. */
    readonly subscribeChanges: Stream.Stream<McpAppPagesChangedEvent>;
    /** Current number of connected `subscribeChanges` listeners. */
    readonly activeSubscriberCount: Effect.Effect<number>;
    /** Stream of connected `subscribeChanges` listener counts. */
    readonly activeSubscriberChanges: Stream.Stream<number>;
    /** Resolved HTTP endpoint & auth headers of the configured pages server, if any. */
    readonly resolveActiveServer: Effect.Effect<McpAppPagesResolvedServer | undefined>;
    /**
     * The configured server's address, the apps hidden from T3, and the fingerprint that changes
     * with its entry or credential, without connecting to it.
     */
    readonly activeServer: Effect.Effect<
      | { readonly url: string; readonly fingerprint: string; readonly hidden: ReadonlySet<string> }
      | undefined
    >;
    /**
     * Calls a tool the server lists for T3 itself, with no page or thread behind it. Leaving
     * hidden apps alone is the caller's to honor: T3 cannot tell which app a call reaches.
     */
    readonly callServerTool: (
      name: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2McpCallToolResult, McpAppRequestError>;
  }
>()("t3/mcpApps/McpAppPages") {}

export const PAGE_DOCUMENT_PREFIX = MCP_APP_PAGE_ATTACHMENT_PREFIX;
const CONNECT_TIMEOUT = "30 seconds";
const REQUEST_TIMEOUT = "30 seconds";
const TOOLS_CACHE_TTL_MS = 60_000;

/** Executor's app slug: the tool-name prefix before the first ".". */
const appIdOf = (toolName: string) => {
  const dot = toolName.indexOf(".");
  return dot <= 0 ? toolName : toolName.slice(0, dot);
};
const rowsToolOf = (appId: string) => `${appId}.list_items`;

const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 12);

/** Names the server and app, so a document stops being served once either changes. */
const pageSegment = (server: PagesServer, appId: string) =>
  `${PAGE_DOCUMENT_PREFIX}${server.key}-${shortHash(appId)}`;

const encodeTool = Schema.encodeSync(McpSchema.Tool);

const visibleToModel = (tool: McpSchema.Tool) => {
  const visibility =
    Predicate.isObject(tool._meta) && Predicate.isObject(tool._meta.ui)
      ? tool._meta.ui.visibility
      : undefined;
  return !Array.isArray(visibility) || visibility.includes("model");
};

/** A tool T3 opens as a page: one with a UI that a host may invoke itself (not app-only). */
const pageUriOf = (tool: McpSchema.Tool) =>
  visibleToModel(tool) ? mcpAppToolResourceUri(tool._meta) : undefined;

const isAppRead = (tool: McpSchema.Tool) =>
  tool.annotations?.readOnlyHint === true && mcpAppToolCallableByApp(tool._meta);

const requiresNothing = (schema: unknown) =>
  !Predicate.isObject(schema) || !Array.isArray(schema.required) || schema.required.length === 0;

const PROJECT_FIELDS = ["app", "desk", "key"] as const;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

const requiredNames = (schema: Record<string, unknown>): ReadonlyArray<unknown> =>
  Array.isArray(schema.required) ? schema.required : [];

/**
 * A tool Plana can open for one project: `project` is an object whose `app`, `desk` and `key`
 * take any string, and nothing but `project` (or its three fields) is required.
 */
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

const ListItems = Schema.Struct({ items: Schema.Array(Schema.Unknown) });
const ListItem = Schema.Struct({
  id: Schema.Trimmed.check(Schema.isNonEmpty()),
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  collection: Schema.optionalKey(Schema.Unknown),
  action: Schema.optionalKey(Schema.Literal("create")),
  tool: Schema.String,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeListItems = Schema.decodeUnknownOption(ListItems);
const decodeListItem = Schema.decodeUnknownOption(ListItem);

function pagesFromTools(input: {
  readonly tools: ReadonlyArray<McpSchema.Tool>;
  readonly rowsByApp: ReadonlyMap<string, unknown>;
  readonly hidden: ReadonlySet<string>;
}): ReadonlyArray<McpAppPagesApp> {
  const apps = new Map<
    string,
    { pages: Array<McpAppPagesApp["pages"][number]>; projectTools: Array<string> }
  >();
  for (const tool of input.tools) {
    const resourceUri = pageUriOf(tool);
    if (resourceUri === undefined) continue;
    const appId = appIdOf(tool.name);
    const app = apps.get(appId) ?? { pages: [], projectTools: [] };
    if (acceptsProject(tool.inputSchema)) app.projectTools.push(tool.name);
    app.pages.push({
      pageTool: tool.name,
      title: toolTitle(tool),
      resourceUri,
      sidebar: requiresNothing(tool.inputSchema),
      ...(isAppRead(tool) ? { readOnly: true as const } : {}),
    });
    apps.set(appId, app);
  }
  return [...apps].map(([id, { pages, projectTools }]) => {
    const hidden = input.hidden.has(id);
    // Sorted, so the choice does not depend on the order Executor lists tools in.
    const projectTool = hidden ? undefined : projectTools.toSorted()[0];
    const pageTools = new Map(pages.map((page) => [page.pageTool, page]));
    const listed = Option.getOrUndefined(decodeListItems(input.rowsByApp.get(id)))?.items ?? [];
    const rows = hidden
      ? []
      : listed.flatMap((raw): ReadonlyArray<McpAppPageRow> => {
          const row = Option.getOrUndefined(decodeListItem(raw));
          if (row === undefined) return [];
          // An app names its own tools without the slug Executor gave it at install.
          const pageTool = `${id}.${row.tool}`;
          const page = pageTools.get(pageTool);
          if (!page || (row.action === "create" && !page.readOnly)) return [];
          const collection = typeof row.collection === "string" ? row.collection.trim() : "";
          return [
            {
              id: row.id,
              title: row.title,
              ...(collection ? { collection } : {}),
              ...(row.action === "create" ? { action: row.action } : {}),
              ...(row.subtitle === undefined ? {} : { subtitle: row.subtitle }),
              pageTool,
              arguments: row.arguments,
            },
          ];
        });
    return { id, pages, ...(projectTool === undefined ? {} : { projectTool }), rows };
  });
}

interface PagesServer {
  readonly name: string;
  readonly config: McpServerConfig & { readonly transport: { readonly type: "http" } };
  /** Changes with the saved config, so a changed server gets a new connection. */
  readonly fingerprint: string;
  /** Changes with the server's name and address, so its documents stop being served. */
  readonly key: string;
  readonly hidden: ReadonlySet<string>;
  readonly ready: ResolvedMcpServer | undefined;
  readonly missing: ReadonlyArray<string>;
}

interface LiveConnection {
  readonly fingerprint: string;
  /** The server as resolved for this connection, to re-check T3's sign-in before reuse. */
  readonly headers: McpAppPagesResolvedServer["headers"];
  readonly resolved: ResolvedMcpServer;
  readonly client: McpClient.McpClient;
  /** The OAuth token the connection carries, handed back as refused after a 401. */
  readonly token: string | undefined;
  discovery: Effect.Success<ReturnType<typeof makeDiscovery>>;
}

function readTools(tools: ReadonlyArray<McpSchema.Tool>, server: string) {
  const listed = new Map(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint === true]));
  const reads = new Set(tools.filter((tool) => listed.get(tool.name)).map((tool) => tool.name));
  // These are the property app contract's gateway reads, not a permission grant.
  if (server === "executor") {
    for (const name of listed.keys()) {
      if (!name.endsWith(".show_case")) continue;
      const app = appIdOf(name);
      if (!reads.has(name) || !reads.has(`${app}.show_property`)) continue;
      for (const read of [
        "cases.get",
        "cases.list",
        "properties.get",
        "properties.list",
        "desks.list",
        "files.list",
      ]) {
        const path = `${app}.${read}`;
        if (!listed.has(path)) reads.add(path);
      }
    }
  }
  return reads;
}

const makeDiscovery = Effect.fn("McpAppPages.makeDiscovery")(function* (
  client: McpClient.McpClient,
  serverName: string,
) {
  let snapshot:
    | { tools: ReadonlyArray<McpSchema.Tool>; reads: ReadonlySet<string>; expires: number }
    | undefined;
  let startedAt: number | undefined;
  // A new listing replaces the tool objects, even on a deploy that keeps the same URI.
  const documents = new WeakMap<McpSchema.Tool, McpAppReference>();
  const documentsByTool = new Map<
    string,
    { readonly resourceUri: string; readonly document: McpAppReference }
  >();
  const list = yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const begun = yield* Clock.currentTimeMillis;
      if (startedAt === undefined || begun < startedAt) startedAt = begun;
      const tools = yield* client.listTools({ timeout: REQUEST_TIMEOUT });
      snapshot = {
        tools,
        reads: readTools(tools, serverName),
        expires: (yield* Clock.currentTimeMillis) + TOOLS_CACHE_TTL_MS,
      };
      return tools;
    }),
    0,
  );
  const cached = Effect.fn("McpAppPages.discovery.cached")(function* (watched = false) {
    if (snapshot === undefined) return undefined;
    if (watched) return snapshot.tools;
    const now = yield* Clock.currentTimeMillis;
    return now < snapshot.expires ? snapshot.tools : undefined;
  });
  return {
    list,
    cached,
    documents,
    documentsByTool,
    reads: () => snapshot?.reads,
    startedBefore: (timestamp: number) => startedAt !== undefined && startedAt < timestamp,
  };
});

const reasonOf = (cause: unknown) =>
  McpClientError.isMcpClientError(cause) ? cause.reason : undefined;
const isAuthDenial = (cause: unknown) => {
  const reason = reasonOf(cause);
  return reason?._tag === "HttpError" && (reason.status === 401 || reason.status === 403);
};
const isSessionEnd = (cause: unknown) => reasonOf(cause)?._tag === "ClosedError";
const isSessionExpired = (cause: unknown) => {
  const reason = reasonOf(cause);
  return reason?._tag === "ClosedError" && reason.sessionExpired === true;
};

/** A connection's failure, with the OAuth token it carried, so a refusal can refresh it. */
class ConnectionFailure extends Schema.TaggedError<ConnectionFailure>()(
  "McpAppPagesConnectionFailure",
  { cause: Schema.Defect(), token: Schema.UndefinedOr(Schema.String) },
) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const toCallResult = (
  result: McpSchema.CallToolResult,
): ProviderAdapter.ProviderAdapterV2McpCallToolResult => ({
  content: result.content,
  ...(result.structuredContent === undefined
    ? {}
    : { structuredContent: result.structuredContent }),
  ...(result.isError === undefined ? {} : { isError: result.isError }),
  ...(result._meta === undefined ? {} : { _meta: result._meta }),
});

/** Executor's gateway tool: it reaches app tools that `tools/list` leaves out. */
const GATEWAY_TOOL = "call";
const APP_SLUG = /^[A-Za-z0-9][\w-]*$/u;
const TOOL_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u;

/** The `call` path for `<appId>.<tool>`, or nothing when either part could escape the app. */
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

  const expandServerTransport = (name: string, transport: PagesServer["config"]["transport"]) =>
    sharedExpandServerTransport(name, transport, spawner);

  let memoizedServer:
    | { readonly settings: object; readonly value: PagesServer | undefined }
    | undefined;

  const currentServer = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (current !== undefined && memoizedServer?.settings === current) {
      return memoizedServer.value;
    }
    const name = current?.mcpAppPages.server ?? "";
    const entry = name === "" ? undefined : current?.mcpServers[name];
    if (current === undefined || entry === undefined || entry.transport.type !== "http") {
      if (current !== undefined) memoizedServer = { settings: current, value: undefined };
      return undefined;
    }
    const httpEntry = entry as PagesServer["config"];
    const hasEnvRefs =
      environmentReferenceNames([{ name, transport: httpEntry.transport }]).length > 0;
    const { ready, missing } = yield* expandServerTransport(name, httpEntry.transport);
    const credentialKey =
      ready !== undefined && ready.transport.type === "http"
        ? encodeJson(
            Object.entries(mcpServerVariableRecord(ready.transport.headers))
              .map(([key, value]) => [key.toLowerCase(), value] as const)
              .toSorted(([a], [b]) => a.localeCompare(b)),
          )
        : encodeJson(httpEntry.transport.headers);
    const resolved: PagesServer = {
      name,
      config: httpEntry,
      fingerprint: encodeJson([name, httpEntry.transport, credentialKey]),
      key: shortHash(`${name}\u0000${httpEntry.transport.url}\u0000${credentialKey}`),
      hidden: new Set(current.mcpAppPages.hidden),
      ready,
      missing,
    };
    if (!hasEnvRefs) memoizedServer = { settings: current, value: resolved };
    return resolved;
  });

  /** T3's OAuth token for the server, if it holds a sign-in. */
  const tokenFor = Effect.fn("McpAppPages.tokenFor")(function* (
    server: ResolvedMcpServer,
    refusedToken: string | undefined,
  ) {
    if (Option.isNone(oauth)) return undefined;
    // A refresh it starts must finish and save, or a rotated token could be lost;
    // bound how long the caller waits so a stalled issuer cannot wedge the semaphore.
    const fiber = yield* oauth.value
      .accessToken(server, refusedToken)
      .pipe(Effect.uninterruptible, Effect.forkDetach);
    return yield* Fiber.join(fiber).pipe(
      Effect.interruptible,
      Effect.timeoutOrElse({
        duration: CONNECT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            fail("request-failed", new Error("Timed out refreshing sign-in for the app server.")),
          ),
      }),
    );
  });

  /** Headers as an agent's request carries them: `${NAME}` expanded, and T3's sign-in if it holds one. */
  const resolveConnection = Effect.fn("McpAppPages.resolveConnection")(function* (
    server: PagesServer,
    refusedToken: string | undefined,
  ) {
    const { ready, missing } = server;
    if (ready === undefined || ready.transport.type !== "http") {
      return yield* fail(
        "request-failed",
        new Error(`Set ${missing.join(", ")} for the app server.`),
      );
    }
    const token = yield* tokenFor(ready, refusedToken);
    const baseHeaders = mcpServerVariableRecord(ready.transport.headers);
    const headers =
      token === undefined
        ? baseHeaders
        : {
            ...Object.fromEntries(
              Object.entries(baseHeaders).filter(([key]) => key.toLowerCase() !== "authorization"),
            ),
            authorization: `Bearer ${token}`,
          };
    return {
      resolved: ready,
      url: ready.transport.url,
      headers,
      token,
    };
  });

  // Acquisition and invalidation run under `connecting`; active requests hold scoped leases.
  let target:
    | { readonly server: PagesServer; readonly refusedToken: string | undefined }
    | undefined;
  let watching: { server: McpAppPagesResolvedServer; rotated: Deferred.Deferred<void> } | undefined;
  const connections = yield* RcRef.make({
    idleTimeToLive: Infinity,
    acquire: Effect.gen(function* () {
      if (target === undefined) return yield* Effect.die("No app pages connection requested.");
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
        // The address and token are the user's; neither goes into traces.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.mapError((cause) => new ConnectionFailure({ cause, token: resolved.token })),
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: CONNECT_TIMEOUT,
          orElse: () =>
            Effect.fail(
              fail("request-failed", new Error("Timed out connecting to the app server.")),
            ),
        }),
      );
      const connection: LiveConnection = {
        fingerprint: server.fingerprint,
        headers: resolved.headers,
        resolved: resolved.resolved,
        client,
        token: resolved.token,
        discovery: yield* makeDiscovery(client, server.name),
      };
      live = connection;
      if (
        watching &&
        watching.server.fingerprint === server.fingerprint &&
        !Equal.equals(watching.server.headers, connection.headers)
      ) {
        yield* Deferred.succeed(watching.rotated, undefined);
      }
      return connection;
    }),
  });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      live = undefined;
      return RcRef.invalidate(connections);
    }),
  );

  const invalidate = (connection: LiveConnection) =>
    Effect.suspend(() => {
      if (live !== connection) return Effect.void;
      live = undefined;
      return RcRef.invalidate(connections);
    });

  const acquireSlow = Effect.fn("McpAppPages.acquire")(function* (
    server: PagesServer,
    refusedToken: string | undefined,
  ) {
    // A sign-out, or a sign-in to another account, must stop the old token going out.
    if (
      live !== undefined &&
      live.fingerprint === server.fingerprint &&
      (refusedToken === undefined || live.token !== refusedToken) &&
      (yield* tokenFor(live.resolved, undefined)) === live.token
    ) {
      return yield* RcRef.get(connections);
    }
    if (live !== undefined) yield* invalidate(live);
    target = { server, refusedToken };
    return yield* RcRef.get(connections);
  }, connecting.withPermits(1));

  const acquire = Effect.fn("McpAppPages.acquireFast")(function* (
    server: PagesServer,
    refusedToken: string | undefined,
  ) {
    const current = live;
    if (
      current !== undefined &&
      current.fingerprint === server.fingerprint &&
      (refusedToken === undefined || current.token !== refusedToken) &&
      (yield* tokenFor(current.resolved, undefined)) === current.token
    ) {
      if (live === current) {
        return yield* RcRef.get(connections);
      }
    }
    return yield* acquireSlow(server, refusedToken);
  });

  /**
   * Runs `use` on the server's connection. An expired session, or a refused OAuth token T3 can
   * refresh, rebuilds the connection once; neither ran the request. Any other refusal is final.
   */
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

  const dropToolCache = Effect.gen(function* () {
    const connection = live;
    if (connection)
      connection.discovery = yield* makeDiscovery(connection.client, connection.resolved.name);
  });

  const watchCatalog = (server: McpAppPagesResolvedServer, listenStartedAt?: number) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const rotated = yield* Deferred.make<void>();
        watching = { server, rotated };
        // Either the stream or the client can be the first to receive a rotated token.
        if (
          live &&
          live.fingerprint === server.fingerprint &&
          !Equal.equals(live.headers, server.headers)
        ) {
          const current = yield* resolveActiveServer;
          if (!current || !Equal.equals(current.headers, server.headers)) {
            yield* Deferred.succeed(rotated, undefined);
          }
        }
        // Only drop a discovery that started before the subscription stream opened; a listing that
        // began after listenStartedAt is already covered by this stream's notifications.
        if (
          listenStartedAt === undefined ||
          live === undefined ||
          live.discovery.startedBefore(listenStartedAt)
        ) {
          yield* dropToolCache;
        }
        return rotated;
      }),
      (rotated) =>
        Effect.suspend(() => {
          if (watching?.rotated !== rotated) return Effect.void;
          watching = undefined;
          return dropToolCache;
        }),
    ).pipe(Effect.map(Deferred.await));

  const isWatched = (connection: LiveConnection) =>
    watching?.server.fingerprint === connection.fingerprint &&
    Equal.equals(watching.server.headers, connection.headers);

  const findTool = (server: PagesServer, name: string, open?: McpAppOpenPageInput) =>
    withConnection(server, (connection) =>
      Effect.gen(function* () {
        const discovery = connection.discovery;
        const watched = isWatched(connection);
        // A deployment can make a page writable before the catalog change notification arrives.
        const speculative = open?.reuseCatalog === "fresh-read-only";
        const reuse = open?.reuseCatalog === true && watched;
        const snapshot = !open || reuse ? yield* discovery.cached(watched) : undefined;
        // Keep speculative discovery separate so it cannot evict other pages’ warm documents.
        const tools = speculative
          ? yield* connection.client.listTools({ timeout: REQUEST_TIMEOUT })
          : snapshot?.some((tool) => tool.name === name)
            ? snapshot
            : yield* discovery.list;
        const tool = tools.find(
          (candidate) => candidate.name === name && (!speculative || isAppRead(candidate)),
        );
        const resourceUri = tool === undefined ? undefined : pageUriOf(tool);
        const byTool = tool ? discovery.documentsByTool.get(tool.name) : undefined;
        const document =
          tool && resourceUri !== undefined
            ? reuse
              ? (discovery.documents.get(tool) ??
                (byTool?.resourceUri === resourceUri ? byTool.document : undefined))
              : speculative && watched && byTool?.resourceUri === resourceUri
                ? byTool.document
                : undefined
            : undefined;
        const warm =
          open && tool && document
            ? {
                document,
                result: yield* connection.client.callTool(
                  { tool, arguments: open.arguments },
                  { timeout: REQUEST_TIMEOUT },
                ),
              }
            : undefined;
        return { tool, tools, warm, discovery, watched, speculative };
      }),
    );

  const callTool = (server: PagesServer, tool: McpSchema.Tool, args: Record<string, unknown>) =>
    withConnection(server, (connection) =>
      connection.client.callTool({ tool, arguments: args }, { timeout: REQUEST_TIMEOUT }),
    );

  const rowsOf = Effect.fn("McpAppPages.rows")(function* (
    server: PagesServer,
    rowTools: ReadonlyArray<McpSchema.Tool>,
  ) {
    const entries = yield* Effect.forEach(
      rowTools,
      (tool): Effect.Effect<ReadonlyArray<readonly [string, unknown]>> => {
        const appId = appIdOf(tool.name);
        // One app that never answers must not hold up the whole list.
        return withConnection(server, (connection) =>
          connection.client.callTool({ tool, arguments: {} }, { timeout: REQUEST_TIMEOUT }),
        ).pipe(
          Effect.map((result) =>
            result.isError === true ? [] : [[appId, result.structuredContent] as const],
          ),
          Effect.catch((cause) =>
            Effect.logWarning("An app's rows could not be listed.", { appId, cause }).pipe(
              Effect.as([]),
            ),
          ),
        );
      },
      { concurrency: 4 },
    );
    return new Map<string, unknown>(entries.flat());
  });

  const list: McpAppPages["Service"]["list"] = Effect.fn("McpAppPages.list")(function* (
    input: McpAppListPagesInput = {},
  ) {
    const server = yield* currentServer;
    if (server === undefined) return { _tag: "off" } as const;
    const requested = input.rowApps && new Set(input.rowApps);
    return yield* withConnection(server, (connection) => {
      const watched = isWatched(connection);
      return watched || Boolean(requested?.size)
        ? connection.discovery
            .cached(watched)
            .pipe(Effect.filterOrElse(Predicate.isNotUndefined, () => connection.discovery.list))
        : connection.discovery.list;
    }).pipe(
      Effect.flatMap((tools) => {
        const pageApps = new Set(
          tools.filter((tool) => pageUriOf(tool) !== undefined).map((tool) => appIdOf(tool.name)),
        );
        const rowTools = [...pageApps].flatMap((id) => {
          if (server.hidden.has(id)) return [];
          const tool = tools.find((candidate) => candidate.name === rowsToolOf(id));
          return tool ? [tool] : [];
        });
        const selected = requested
          ? rowTools.filter((tool) => requested.has(appIdOf(tool.name)))
          : rowTools;
        return rowsOf(server, selected).pipe(
          Effect.map((rowsByApp): McpAppPagesState => ({
            _tag: "ready",
            server: server.name,
            apps: pagesFromTools({ tools, rowsByApp, hidden: server.hidden }),
            ...(requested
              ? {
                  rowApps: rowTools
                    .map((tool) => appIdOf(tool.name))
                    .filter((id) => !requested.has(id)),
                }
              : {}),
          })),
        );
      }),
      Effect.catch((error): Effect.Effect<McpAppPagesState> =>
        Effect.succeed({
          _tag: error.reason === "unauthorized" ? "denied" : "unreachable",
          server: server.name,
          // A client error can carry the server's own text; only T3's messages go on the wire.
          detail:
            error.cause instanceof Error && !McpClientError.isMcpClientError(error.cause)
              ? error.cause.message
              : error.message,
        }),
      ),
    );
  });

  /** The page's server and tool, refusing what pages may not open. */
  const resolvePage = Effect.fn("McpAppPages.resolvePage")(function* (
    pageTool: string,
    open?: McpAppOpenPageInput,
  ) {
    const server = yield* currentServer;
    if (server === undefined) return yield* fail("pages-off");
    const appId = appIdOf(pageTool);
    if (server.hidden.has(appId)) return yield* fail("app-hidden");
    const { tool, tools, warm, discovery, watched, speculative } = yield* findTool(
      server,
      pageTool,
      open,
    );
    const resourceUri = tool === undefined ? undefined : pageUriOf(tool);
    if (tool === undefined || resourceUri === undefined) return yield* fail("not-a-page");
    return { server, appId, tool, tools, resourceUri, warm, discovery, watched, speculative };
  });

  const loadPage = Effect.fn("McpAppPages.loadPage")(function* (
    page: Effect.Success<ReturnType<typeof resolvePage>>,
    input: McpAppOpenPageInput,
  ) {
    const [contents, result] = yield* withConnection(page.server, (connection) =>
      Effect.all(
        [
          connection.client.readResource({ uri: page.resourceUri }, { timeout: REQUEST_TIMEOUT }),
          connection.client.callTool(
            { tool: page.tool, arguments: input.arguments },
            { timeout: REQUEST_TIMEOUT },
          ),
        ],
        { concurrency: 2 },
      ),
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
    if (document === undefined) return yield* fail("unsupported-content");
    page.discovery.documents.set(page.tool, document);
    if (!page.speculative || page.watched) {
      page.discovery.documentsByTool.set(page.tool.name, {
        resourceUri: page.resourceUri,
        document,
      });
    }
    return { document, result };
  });

  const open: McpAppPages["Service"]["open"] = Effect.fn("McpAppPages.open")(function* (input) {
    const page = yield* resolvePage(input.pageTool, input);
    const { document, result } = page.warm ?? (yield* loadPage(page, input));
    const readOnlyTools = page.tools
      .filter((tool) => appIdOf(tool.name) === page.appId && isAppRead(tool))
      .map((tool) => tool.name);
    return {
      document,
      toolCall: {
        readOnlyTools,
        tool: encodeTool(page.tool),
        arguments: input.arguments,
        result: toCallResult(result),
      },
    };
  });

  const source: McpAppPages["Service"]["source"] = Effect.fn("McpAppPages.source")(
    function* (pageTool) {
      const { server, appId, tools, resourceUri } = yield* resolvePage(pageTool);
      const namespaced = pageTool.indexOf(".") > 0;
      const inApp = (name: string) => !namespaced || appIdOf(name) === appId;
      const appPageUris = new Set(
        tools.flatMap((tool) => {
          const uri = inApp(tool.name) ? mcpAppToolResourceUri(tool._meta) : undefined;
          return uri === undefined ? [] : [uri];
        }),
      );
      appPageUris.add(resourceUri);
      const gateway = namespaced
        ? tools.find((candidate) => candidate.name === GATEWAY_TOOL)
        : undefined;
      const gatewayCallable = (name: string) =>
        gateway !== undefined && inApp(name) && gatewayPathOf(appId, name) !== undefined;
      return {
        // RPCs carry the tool as JSON, and McpClient's tools are class instances.
        listTools: Effect.succeed(
          tools.filter((tool) => inApp(tool.name)).map((tool) => encodeTool(tool)),
        ),
        gatewayCallable,
        callTool: Effect.fn("McpAppPages.source.callTool")(function* (name, args) {
          if (!inApp(name)) return yield* fail("tool-not-callable");
          const tool = tools.find((candidate) => candidate.name === name);
          if (tool !== undefined) return toCallResult(yield* callTool(server, tool, args));
          // Executor lists only page tools; an app's data tools run through its gateway.
          const path = gatewayPathOf(appId, name);
          if (gateway === undefined || path === undefined) return yield* fail("tool-not-callable");
          return fromGateway(
            name,
            yield* callTool(server, gateway, { calls: { path, input: args } }),
          );
        }),
        readResource: (uri) =>
          appPageUris.has(uri) ||
          (namespaced ? uri.startsWith(`ui://${appId}/`) : uri.startsWith("ui://"))
            ? withConnection(server, (connection) =>
                connection.client.readResource({ uri }, { timeout: REQUEST_TIMEOUT }),
              )
            : Effect.fail(fail("not-a-page")),
      } satisfies McpAppSource;
    },
  );

  const documentAllowed: McpAppPages["Service"]["documentAllowed"] = (attachmentId) =>
    currentServer.pipe(
      Effect.map((server) => {
        if (server === undefined) return false;
        const prefix = `${PAGE_DOCUMENT_PREFIX}${server.key}-`;
        if (!attachmentId.startsWith(prefix)) return false;
        return ![...server.hidden].some((appId) =>
          attachmentId.startsWith(`${pageSegment(server, appId)}-`),
        );
      }),
    );

  const knownReads = Effect.fn("McpAppPages.knownReads")(function* (name: string) {
    const connection = live;
    if (!connection || connection.resolved.name !== name) return new Set<string>();
    const discovery = connection.discovery;
    if (!isWatched(connection) && !(yield* discovery.cached(false))) return new Set<string>();
    return discovery.reads() ?? new Set<string>();
  });

  const notifyChanged: McpAppPages["Service"]["notifyChanged"] = (app) => {
    const trimmed = app?.trim();
    const event: McpAppPagesChangedEvent =
      trimmed !== undefined && trimmed.length > 0 ? { app: trimmed } : {};
    return (event.app === undefined ? dropToolCache : Effect.void).pipe(
      Effect.andThen(PubSub.publish(changesPubSub, event)),
      Effect.asVoid,
    );
  };

  const notifyCatalogChanged: McpAppPages["Service"]["notifyCatalogChanged"] = dropToolCache.pipe(
    Effect.andThen(PubSub.publish(changesPubSub, { catalog: true })),
    Effect.asVoid,
  );

  const subscribeChanges: McpAppPages["Service"]["subscribeChanges"] = Stream.unwrap(
    Effect.acquireRelease(
      SubscriptionRef.update(activeSubscribers, (count) => count + 1),
      () => SubscriptionRef.update(activeSubscribers, (count) => Math.max(0, count - 1)),
    ).pipe(Effect.as(Stream.fromPubSub(changesPubSub))),
  );

  const resolveActiveServer: McpAppPages["Service"]["resolveActiveServer"] = Effect.gen(
    function* () {
      const server = yield* currentServer;
      if (server === undefined) return undefined;
      const resolved = yield* resolveConnection(server, undefined).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (resolved === undefined) return undefined;
      return {
        name: server.name,
        fingerprint: server.fingerprint,
        url: resolved.url,
        headers: resolved.headers,
      } satisfies McpAppPagesResolvedServer;
    },
  );

  const activeServer: McpAppPages["Service"]["activeServer"] = Effect.gen(function* () {
    const server = yield* currentServer;
    if (server === undefined) return undefined;
    return {
      url:
        server.ready?.transport.type === "http"
          ? server.ready.transport.url
          : server.config.transport.url,
      fingerprint: server.fingerprint,
      hidden: server.hidden,
    };
  });

  const callServerTool: McpAppPages["Service"]["callServerTool"] = Effect.fn(
    "McpAppPages.callServerTool",
  )(function* (name, args) {
    const server = yield* currentServer;
    if (server === undefined) return yield* fail("pages-off");
    const { tool } = yield* findTool(server, name);
    if (tool === undefined) return yield* fail("tool-not-callable");
    return toCallResult(yield* callTool(server, tool, args));
  });

  return McpAppPages.of({
    list,
    open,
    source,
    documentAllowed,
    notifyChanged,
    notifyCatalogChanged,
    watchCatalog,
    invalidateCatalog: dropToolCache,
    knownReads,
    subscribeChanges,
    activeSubscriberCount: SubscriptionRef.get(activeSubscribers),
    activeSubscriberChanges: SubscriptionRef.changes(activeSubscribers),
    resolveActiveServer,
    activeServer,
    callServerTool,
  });
});

export const layer = Layer.effect(McpAppPages, make);
