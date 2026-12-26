// @effect-diagnostics nodeBuiltinImport:off
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { EXECUTOR_MCP_SERVER } from "@t3tools/shared/planaExecutor";
import * as NodeCrypto from "node:crypto";

import {
  ExecutorItemsPage,
  McpAppProjectRef,
  McpAppRequestError,
  mcpServerVariableRecord,
  type McpAppListPagesInput,
  type McpAppOpenPageInput,
  type McpAppPageOpened,
  McpAppPageRow,
  type McpAppPage,
  type McpAppPagesChangedEvent,
  type McpAppPagesState,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  pageAppId,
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
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";
import * as Schema from "effect/Schema";
import * as RcRef from "effect/RcRef";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { Headers, HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { MCP_APP_PAGE_ATTACHMENT_PREFIX } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import {
  environmentReferenceNames,
  expandServerTransport,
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
  }
>()("t3/mcpApps/McpAppPages") {}

export const PAGE_DOCUMENT_PREFIX = MCP_APP_PAGE_ATTACHMENT_PREFIX;
const CONNECT_TIMEOUT = "30 seconds";
const REQUEST_TIMEOUT = "30 seconds";
const TOOLS_CACHE_TTL_MS = 60_000;
const WATCHED_TOOLS_CACHE_TTL_MS = 5 * 60_000;

const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const shortHash = (value: string) => hash(value).slice(0, 12);

/** Names the server and app, so a document stops being served once either changes. */
const pageSegment = (server: PagesServer, appId: string) =>
  `${PAGE_DOCUMENT_PREFIX}${server.key}-${shortHash(appId)}`;

const encodeTool = Schema.encodeSync(McpSchema.Tool);

/** App-only tools are unavailable to the host, even if they advertise a UI. */
const pageUriOf = (tool: McpSchema.Tool) => {
  const ui = tool._meta?.ui;
  if (Predicate.isObject(ui) && Array.isArray(ui.visibility) && !ui.visibility.includes("model")) {
    return undefined;
  }
  return mcpAppToolResourceUri(tool._meta);
};

const isAppRead = (tool: McpSchema.Tool) =>
  tool.annotations?.readOnlyHint === true && mcpAppToolCallableByApp(tool._meta);

const PROJECT_FIELDS = Object.keys(McpAppProjectRef.fields);

// A project page must accept any app, desk and key, with no other required inputs.
function acceptsProject(schema: McpSchema.ToolJson) {
  if (schema.required?.some((name) => name !== "project")) return false;
  const project = schema.properties?.project;
  if (!Predicate.isObject(project) || project.type !== "object") return false;
  if (
    Array.isArray(project.required) &&
    project.required.some((name) => !PROJECT_FIELDS.includes(name))
  ) {
    return false;
  }
  const fields = project.properties;
  return (
    Predicate.isObject(fields) &&
    PROJECT_FIELDS.every((field) => {
      const spec = fields[field];
      return (
        Predicate.isObject(spec) &&
        spec.type === "string" &&
        spec.enum === undefined &&
        spec.const === undefined
      );
    })
  );
}

const decodeListItems = Schema.decodeUnknownOption(ExecutorItemsPage);
const decodeListItem = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Struct.omit(McpAppPageRow.fields, ["pageTool"]),
    id: Schema.Trimmed.check(Schema.isNonEmpty()),
    collection: Schema.optionalKey(Schema.Unknown),
    tool: Schema.String,
  }),
);

function pageRows(
  id: string,
  pages: ReadonlyArray<McpAppPage>,
  data: unknown,
): ReadonlyArray<McpAppPageRow> {
  const items = Option.getOrUndefined(decodeListItems(data))?.items ?? [];
  const byName = new Map(pages.map((page) => [page.pageTool, page]));
  return items.flatMap((item) => {
    const decoded = Option.getOrUndefined(decodeListItem(item));
    if (!decoded) return [];
    const { tool, collection, ...row } = decoded;
    // The app knows its own tool names, but not the slug assigned on install.
    const pageTool = `${id}.${tool}`;
    const page = byName.get(pageTool);
    if (!page || (row.action === "create" && !page.readOnly)) return [];
    const group = typeof collection === "string" ? collection.trim() : "";
    return [{ ...row, pageTool, ...(group ? { collection: group } : {}) }];
  });
}

function pageCatalog(tools: ReadonlyArray<McpSchema.Tool>, hidden: ReadonlySet<string>) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const pages = tools.flatMap((tool) => {
    const resourceUri = pageUriOf(tool);
    if (resourceUri === undefined) return [];
    const page: McpAppPage = {
      pageTool: tool.name,
      title: tool.title ?? tool.annotations?.title ?? tool.name.slice(tool.name.indexOf(".") + 1),
      resourceUri,
      sidebar: !tool.inputSchema.required?.length,
      ...(isAppRead(tool) ? { readOnly: true } : {}),
    };
    return [{ page, project: acceptsProject(tool.inputSchema) }];
  });
  return Array.from(
    Map.groupBy(pages, ({ page }) => pageAppId(page.pageTool)),
    ([id, entries]) => {
      const visible = !hidden.has(id);
      // Pick the same project tool regardless of discovery order.
      const projectTool = visible
        ? entries
            .filter((entry) => entry.project)
            .map(({ page }) => page.pageTool)
            .sort()[0]
        : undefined;
      return {
        id,
        pages: entries.map(({ page }) => page),
        ...(projectTool === undefined ? {} : { projectTool }),
        rowTool: visible ? byName.get(`${id}.list_items`) : undefined,
      };
    },
  );
}

interface PagesServer {
  readonly name: string;
  readonly url: string;
  readonly ready: ResolvedMcpServer | undefined;
  readonly missing: ReadonlyArray<string>;
  /** Changes with the saved config, so a changed server gets a new connection. */
  readonly fingerprint: string;
  /** Changes with the server's name and address, so its documents stop being served. */
  readonly key: string;
  readonly hidden: ReadonlySet<string>;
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
  if (server === EXECUTOR_MCP_SERVER) {
    for (const name of listed.keys()) {
      if (!name.endsWith(".show_case")) continue;
      const app = pageAppId(name);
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
    | { tools: ReadonlyArray<McpSchema.Tool>; reads: ReadonlySet<string>; listedAt: number }
    | undefined;
  let startedAt: number | undefined;
  // A new listing replaces the tool objects, even on a deploy that keeps the same URI.
  const documents = new WeakMap<McpSchema.Tool, McpAppReference>();
  const list = yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const begun = yield* Clock.currentTimeMillis;
      if (startedAt === undefined || begun < startedAt) startedAt = begun;
      const tools = yield* client.listTools({ timeout: REQUEST_TIMEOUT });
      startedAt = begun;
      snapshot = {
        tools,
        reads: readTools(tools, serverName),
        listedAt: yield* Clock.currentTimeMillis,
      };
      return tools;
    }),
    0,
  );
  const cached = Effect.fn("McpAppPages.discovery.cached")(function* (watched = false) {
    if (snapshot === undefined) return undefined;
    const now = yield* Clock.currentTimeMillis;
    const ttl = watched ? WATCHED_TOOLS_CACHE_TTL_MS : TOOLS_CACHE_TTL_MS;
    return now < snapshot.listedAt + ttl ? snapshot.tools : undefined;
  });
  return {
    list,
    cached,
    documents,
    reads: () => snapshot?.reads,
    startedBefore: (timestamp: number) => startedAt !== undefined && startedAt <= timestamp,
  };
});

const isAuthDenial = ({ reason }: McpClientError.McpClientError) =>
  reason._tag === "HttpError" && (reason.status === 401 || reason.status === 403);

/** A connection's failure, with the OAuth token it carried, so a refusal can refresh it. */
class ConnectionFailure extends Schema.TaggedError<ConnectionFailure>()(
  "McpAppPagesConnectionFailure",
  { cause: McpClientError.McpClientError, token: Schema.UndefinedOr(Schema.String) },
) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const toCallResult = Schema.encodeSync(McpSchema.CallToolResult);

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

const decodeExecutorCall = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.String,
    execution: Schema.optional(
      Schema.Struct({
        value: Schema.optional(
          Schema.Struct({
            ok: Schema.Boolean,
            value: Schema.optional(Schema.Unknown),
            error: Schema.optional(Schema.Unknown),
          }),
        ),
      }),
    ),
  }),
);

const fromGateway = (
  name: string,
  result: McpSchema.CallToolResult,
): ProviderAdapter.ProviderAdapterV2McpCallToolResult => {
  if (result.isError === true) return toCallResult(result);
  const answer = Option.getOrUndefined(decodeExecutorCall(result.structuredContent));
  const unwrapped = answer?.execution?.value;
  if (answer?.status !== "completed" || !unwrapped) {
    const text = `Executor did not finish ${name} (${answer?.status ?? "unreadable"}). If it waits for approval, allow the tool in Executor.`;
    return { content: [{ type: "text", text }], isError: true };
  }
  if (!unwrapped.ok) {
    const message = Predicate.isObject(unwrapped.error) ? unwrapped.error["message"] : undefined;
    const text = typeof message === "string" ? message : `Executor could not run ${name}.`;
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
  const snapshotLocks = yield* KeyedLock.make<string>();
  const changesPubSub = yield* PubSub.sliding<McpAppPagesChangedEvent>({ capacity: 64 });
  const activeSubscribers = yield* SubscriptionRef.make(0);
  let live: LiveConnection | undefined;

  const fail = (reason: McpAppRequestError["reason"], cause?: unknown) =>
    new McpAppRequestError({ reason, ...(cause === undefined ? {} : { cause }) });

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
    const { transport } = entry;
    const { ready, missing } = yield* expandServerTransport(name, transport, spawner);
    const resolved = ready?.transport.type === "http" ? ready.transport : undefined;
    const url = resolved?.url ?? transport.url;
    const credentialKey = resolved
      ? encodeJson(
          Object.entries(mcpServerVariableRecord(resolved.headers))
            .map(([key, value]) => [key.toLowerCase(), value] as const)
            .toSorted(([a], [b]) => a.localeCompare(b)),
        )
      : encodeJson(transport.headers);
    const server: PagesServer = {
      name,
      url,
      ready,
      missing,
      fingerprint: hash(encodeJson([name, transport, resolved])),
      key: shortHash(`${name}\u0000${url}\u0000${credentialKey}`),
      hidden: new Set(current.mcpAppPages.hidden),
    };
    // An environment variable can change while the settings stay the same.
    if (environmentReferenceNames([{ name, transport }]).length === 0) {
      memoizedServer = { settings: current, value: server };
    }
    return server;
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
    const baseHeaders = Headers.fromInput(mcpServerVariableRecord(ready.transport.headers));
    const headers =
      token === undefined
        ? baseHeaders
        : Headers.set(baseHeaders, "authorization", `Bearer ${token}`);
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

  const invalidate = (connection: LiveConnection) =>
    Effect.suspend(() => {
      if (live !== connection) return Effect.void;
      live = undefined;
      return RcRef.invalidate(connections);
    });

  const acquire = Effect.fn("McpAppPages.acquire")(function* (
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

  /**
   * Runs `use` on the server's connection. An expired session, or a refused OAuth token T3 can
   * refresh, rebuilds the connection once; neither ran the request. Any other refusal is final.
   */
  const withConnection = Effect.fn("McpAppPages.withConnection")(function* <A>(
    server: PagesServer,
    use: (connection: LiveConnection) => Effect.Effect<A, McpClientError.McpClientError>,
  ) {
    let refusedToken: string | undefined;
    for (let retried = false; ; retried = true) {
      const result = yield* Effect.gen(function* () {
        const connection = yield* acquire(server, refusedToken);
        return yield* use(connection).pipe(
          Effect.tapError((cause) =>
            cause.reason._tag === "ClosedError" || isAuthDenial(cause)
              ? invalidate(connection).pipe(connecting.withPermits(1))
              : Effect.void,
          ),
          Effect.mapError((cause) => new ConnectionFailure({ cause, token: connection.token })),
        );
      }).pipe(Effect.scoped, Effect.result);
      if (Result.isSuccess(result)) return result.success;
      const error = result.failure;
      if (error._tag === "McpAppRequestError") return yield* error;
      const denied = isAuthDenial(error.cause);
      refusedToken = denied ? error.token : undefined;
      const { reason } = error.cause;
      const expired = reason._tag === "ClosedError" && reason.sessionExpired;
      if (retried || (refusedToken === undefined && !expired)) {
        return yield* fail(denied ? "unauthorized" : "request-failed", error.cause);
      }
    }
  });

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
        const document = tool && reuse ? discovery.documents.get(tool) : undefined;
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
        return { tool, tools, warm, discovery };
      }),
    );

  const callTool = (server: PagesServer, tool: McpSchema.Tool, args: Record<string, unknown>) =>
    withConnection(server, (connection) =>
      connection.client.callTool({ tool, arguments: args }, { timeout: REQUEST_TIMEOUT }),
    );

  const list: McpAppPages["Service"]["list"] = Effect.fn("McpAppPages.list")(function* (
    input: McpAppListPagesInput = {},
  ) {
    const server = yield* currentServer;
    if (server === undefined) return { _tag: "off" } as const;
    const requested = input.rowApps && new Set(input.rowApps);
    const discovery = yield* withConnection(server, (connection) =>
      requested?.size
        ? connection.discovery
            .cached(isWatched(connection))
            .pipe(Effect.filterOrElse(Predicate.isNotUndefined, () => connection.discovery.list))
        : connection.discovery.list,
    ).pipe(Effect.result);
    if (Result.isFailure(discovery)) {
      const { reason, cause, message } = discovery.failure;
      return {
        _tag: reason === "unauthorized" ? "denied" : "unreachable",
        server: server.name,
        // A client error can carry the server's own text. Send only T3's messages.
        detail:
          cause instanceof Error && !McpClientError.isMcpClientError(cause)
            ? cause.message
            : message,
      } as const;
    }
    const catalog = pageCatalog(discovery.success, server.hidden);
    const apps = yield* Effect.forEach(
      catalog,
      Effect.fnUntraced(function* ({ rowTool, ...app }) {
        if (!rowTool || (requested && !requested.has(app.id))) return { ...app, rows: [] };
        const result = yield* callTool(server, rowTool, {}).pipe(Effect.result);
        if (Result.isFailure(result)) {
          yield* Effect.logWarning("An app's rows could not be listed.", {
            appId: app.id,
            cause: result.failure,
          });
          return { ...app, rows: [] };
        }
        return {
          ...app,
          rows: result.success.isError
            ? []
            : pageRows(app.id, app.pages, result.success.structuredContent),
        };
      }),
      { concurrency: 4 },
    );
    return {
      _tag: "ready",
      server: server.name,
      apps,
      ...(requested
        ? {
            rowApps: catalog
              .filter(({ id, rowTool }) => rowTool && !requested.has(id))
              .map(({ id }) => id),
          }
        : {}),
    } as const;
  });

  /** The page's server and tool, refusing what pages may not open. */
  const resolvePage = Effect.fn("McpAppPages.resolvePage")(function* (
    pageTool: string,
    open?: McpAppOpenPageInput,
  ) {
    const server = yield* currentServer;
    if (server === undefined) return yield* fail("pages-off");
    const appId = pageAppId(pageTool);
    if (server.hidden.has(appId)) return yield* fail("app-hidden");
    const { tool, tools, warm, discovery } = yield* findTool(server, pageTool, open);
    const resourceUri = tool === undefined ? undefined : pageUriOf(tool);
    if (tool === undefined || resourceUri === undefined) return yield* fail("not-a-page");
    return { server, appId, tool, tools, resourceUri, warm, discovery };
  });

  const loadPage = Effect.fn("McpAppPages.loadPage")(function* (
    page: Effect.Success<ReturnType<typeof resolvePage>>,
    input: McpAppOpenPageInput,
  ) {
    // Keep separate retry boundaries so a resource read auth/session retry never replays a writable tool call.
    const [contents, result] = yield* Effect.all(
      [
        withConnection(page.server, (connection) =>
          connection.client.readResource({ uri: page.resourceUri }, { timeout: REQUEST_TIMEOUT }),
        ),
        callTool(page.server, page.tool, input.arguments),
      ],
      { concurrency: 2 },
    );
    const document = yield* snapshotMcpApp({
      attachmentsDir: config.attachmentsDir,
      locks: snapshotLocks,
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
    return { document, result };
  });

  const open: McpAppPages["Service"]["open"] = Effect.fn("McpAppPages.open")(function* (input) {
    const page = yield* resolvePage(input.pageTool, input);
    const { document, result } = page.warm ?? (yield* loadPage(page, input));
    const readOnlyTools = page.tools
      .filter((tool) => pageAppId(tool.name) === page.appId && isAppRead(tool))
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
      const inApp = (name: string) => !namespaced || pageAppId(name) === appId;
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
    const event: McpAppPagesChangedEvent = trimmed ? { app: trimmed } : {};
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
  });
});

export const layer = Layer.effect(McpAppPages, make);
