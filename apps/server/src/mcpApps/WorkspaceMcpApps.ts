/**
 * SEP-1865 Workspace MCP Apps service.
 * Configured by the `workspaceMcp` server setting; `T3CODE_WORKSPACE_MCP_TOKEN` supplies the
 * token when the setting has none, as a sandbox bootstrap injects it.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest for a URL cache key.
import * as NodeCrypto from "node:crypto";

import {
  type McpAppCallToolResult,
  type ServerSettings,
  WorkspaceMcpError,
  type WorkspaceMcpAppPage,
  type WorkspaceMcpAppSidebarItem,
  type WorkspaceMcpAppsPayload,
  type WorkspaceMcpCallToolInput,
  type WorkspaceMcpEvent,
  type WorkspaceMcpListPagesInput,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppCsp,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
  type McpAppPermissions,
  readMcpAppCsp,
  readMcpAppPermissions,
} from "@t3tools/shared/mcpApp";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerSettingsService from "../serverSettings.ts";
import { readMcpAppDocument } from "./McpAppSnapshot.ts";
import * as SseDecode from "./SseDecode.ts";
import * as WorkspaceMcpClient from "./WorkspaceMcpClient.ts";
import { type McpEndpointConfig, WorkspaceMcpRequestError } from "./WorkspaceMcpClient.ts";

export const UI_DOCUMENT_SANDBOX = "sandbox allow-scripts allow-forms allow-downloads";
export const WORKSPACE_MCP_UI_PATH = "/api/workspace-mcp-apps/ui";
// Part of every UI URL and of the immutable check. Bump it whenever hardenWorkspaceMcpHtml changes.
const UI_DOCUMENT_REVISION = "2";
const TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const ROOT_URI_RE = /^ui:\/\/[^/]+\/([^/]+)\/index\.html$/i;
const ITEM_URI_RE = /^ui:\/\/[^/]+\/([^/]+)\/items\/(.+)$/i;
const utf8Encoder = new TextEncoder();

interface McpResourceRecord {
  readonly uri?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly mimeType?: unknown;
  readonly _meta?: unknown;
}

interface DiscoveredApp {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly uri: string;
  readonly version?: string;
  readonly permissions?: McpAppPermissions;
}

export interface DiscoveryCache {
  readonly fetchedAt: number;
  readonly connected: boolean;
  readonly host: string;
  readonly workspaceKey: string;
  readonly discoveredSlugs: ReadonlyArray<string>;
  readonly apps: ReadonlyArray<DiscoveredApp>;
  readonly sidebarItemsBySlug: Readonly<Record<string, ReadonlyArray<WorkspaceMcpAppSidebarItem>>>;
  readonly error?: string;
}

interface DiscoveryState {
  readonly cache: DiscoveryCache | null;
  readonly generation: number;
  readonly upstreamListening: boolean;
}

interface ExecutorCallResultEntry {
  readonly ok?: boolean;
  readonly value?: unknown;
  readonly error?: unknown;
}

export interface WorkspaceMcpUiDocument {
  readonly html: string;
  readonly immutable: boolean;
}

export class WorkspaceMcpApps extends Context.Service<
  WorkspaceMcpApps,
  {
    readonly listPages: (
      input?: WorkspaceMcpListPagesInput,
    ) => Effect.Effect<WorkspaceMcpAppsPayload>;
    readonly readUiDocument: (input: {
      readonly slug: string;
      readonly workspace?: string | null;
      readonly version?: string | null;
      readonly revision?: string | null;
    }) => Effect.Effect<WorkspaceMcpUiDocument, WorkspaceMcpError>;
    readonly callTool: (
      input: WorkspaceMcpCallToolInput,
    ) => Effect.Effect<McpAppCallToolResult, WorkspaceMcpError>;
    readonly subscribeEvents: Stream.Stream<WorkspaceMcpEvent>;
  }
>()("t3/mcpApps/WorkspaceMcpApps") {}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function splitSubtitleAndBadge(description?: string): { subtitle?: string; badge?: string } {
  if (!description) return {};
  const parts = description
    .split("·")
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    return {
      ...(parts[0] ? { subtitle: parts[0] } : {}),
      badge: parts.slice(1).join(" · "),
    };
  }
  return { subtitle: description };
}

function readResourceVersion(meta: unknown): string | undefined {
  if (!Predicate.isObject(meta) || typeof meta.version !== "string") return undefined;
  return meta.version.trim() || undefined;
}

function readResourcePermissions(meta: unknown): McpAppPermissions | undefined {
  if (!Predicate.isObject(meta) || !Predicate.isObject(meta.ui)) return undefined;
  return readMcpAppPermissions(meta.ui.permissions);
}

/** Identifies the configured endpoint inside UI URLs, so a new workspace never hits an old cache. */
function workspaceMcpKey(mcpUrl: string): string {
  return NodeCrypto.createHash("sha256").update(mcpUrl).digest("hex").slice(0, 16);
}

function workspaceMcpUiUrl(slug: string, workspaceKey: string, version?: string): string {
  const params = new URLSearchParams({ slug, w: workspaceKey, r: UI_DOCUMENT_REVISION });
  if (version !== undefined) params.set("v", version);
  return `${WORKSPACE_MCP_UI_PATH}?${params.toString()}`;
}

export function parseWorkspaceMcpResources(resources: ReadonlyArray<unknown>): {
  readonly apps: ReadonlyArray<DiscoveredApp>;
  readonly sidebarItemsBySlug: Record<string, Array<WorkspaceMcpAppSidebarItem>>;
} {
  const appsBySlug = new Map<string, DiscoveredApp>();
  const sidebarItemsBySlug: Record<string, Array<WorkspaceMcpAppSidebarItem>> = {};

  for (const raw of resources) {
    if (!Predicate.isObject(raw)) continue;
    const resource = raw as McpResourceRecord;
    const mimeType =
      typeof resource.mimeType === "string"
        ? resource.mimeType.replace(/\s+/g, "").toLowerCase()
        : "";
    if (mimeType !== MCP_APP_MIME_TYPE || typeof resource.uri !== "string") continue;

    const rootMatch = ROOT_URI_RE.exec(resource.uri);
    if (rootMatch?.[1]) {
      const slug = decodeURIComponent(rootMatch[1]);
      const version = readResourceVersion(resource._meta);
      const permissions = readResourcePermissions(resource._meta);
      appsBySlug.set(slug, {
        slug,
        name:
          typeof resource.name === "string" && resource.name.trim() !== ""
            ? resource.name.trim()
            : slug,
        ...(typeof resource.description === "string" ? { description: resource.description } : {}),
        uri: resource.uri,
        ...(version === undefined ? {} : { version }),
        ...(permissions === undefined ? {} : { permissions }),
      });
      continue;
    }

    const itemMatch = ITEM_URI_RE.exec(resource.uri);
    if (itemMatch?.[1] && itemMatch[2]) {
      const slug = decodeURIComponent(itemMatch[1]);
      const id = decodeURIComponent(itemMatch[2]);
      const { subtitle, badge } = splitSubtitleAndBadge(
        typeof resource.description === "string" ? resource.description : undefined,
      );
      const list = (sidebarItemsBySlug[slug] ??= []);
      list.push({
        id,
        label:
          typeof resource.name === "string" && resource.name.trim() !== ""
            ? resource.name.trim()
            : id,
        ...(subtitle ? { subtitle } : {}),
        ...(badge ? { badge } : {}),
        uri: resource.uri,
      });
    }
  }

  return {
    apps: [...appsBySlug.values()],
    sidebarItemsBySlug,
  };
}

export function hardenWorkspaceMcpHtml(html: string, metaUi: unknown): string | null {
  if (html.trim() === "" || utf8Encoder.encode(html).byteLength > MCP_APP_MAX_HTML_BYTES) {
    return null;
  }
  const csp = Predicate.isObject(metaUi) ? readMcpAppCsp(metaUi.csp) : undefined;
  // The document bootstrap goes last so it is the document's first script, as upstream applies it.
  return injectMcpAppDocumentBootstrap(
    injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(injectMcpAppCsp(html, csp))),
  );
}

/** The app's UI document at `uri`, hardened as T3 puts it in the frame. */
export const readWorkspaceMcpAppHtml = Effect.fn("WorkspaceMcpApps.readAppHtml")(function* (
  request: WorkspaceMcpClient.WorkspaceMcpClient["Service"]["request"],
  cfg: McpEndpointConfig,
  uri: string,
) {
  const res = yield* request(cfg, "resources/read", { uri });
  const contents = Array.isArray(res.contents) ? res.contents : [];
  const document = readMcpAppDocument(contents, uri);
  if (document === undefined || document.html === null) {
    return yield* new WorkspaceMcpRequestError({
      operation: uri,
      reason: "invalid-document",
    });
  }
  const hardened = hardenWorkspaceMcpHtml(document.html, document.meta);
  if (hardened === null) {
    return yield* new WorkspaceMcpRequestError({
      operation: uri,
      reason: "invalid-document",
    });
  }
  return { html: hardened, version: readResourceVersion(document.resourceMeta) };
});

export function buildWorkspaceAppsPayload(cache: DiscoveryCache): WorkspaceMcpAppsPayload {
  const sorted = [...cache.apps].sort((a, b) => {
    const aHasItems = (cache.sidebarItemsBySlug[a.slug]?.length ?? 0) > 0 ? 0 : 1;
    const bHasItems = (cache.sidebarItemsBySlug[b.slug]?.length ?? 0) > 0 ? 0 : 1;
    if (aHasItems !== bHasItems) return aHasItems - bHasItems;
    return a.name.localeCompare(b.name);
  });

  const pages: Array<WorkspaceMcpAppPage> = sorted.map((app) => {
    const items = cache.sidebarItemsBySlug[app.slug] ?? [];
    const hasSidebarItems = items.length > 0;
    return {
      slug: app.slug,
      label: app.name,
      section: hasSidebarItems ? "Workspace" : "Appar",
      icon: hasSidebarItems ? "building-2" : "app-window",
      ...(hasSidebarItems ? { badge: String(items.length), hasSidebarItems: true } : {}),
      uri: app.uri,
      mimeType: MCP_APP_MIME_TYPE,
      ...(app.version === undefined ? {} : { version: app.version }),
      ...(app.permissions === undefined ? {} : { permissions: app.permissions }),
      uiUrl: workspaceMcpUiUrl(app.slug, cache.workspaceKey, app.version),
    };
  });

  return {
    pages,
    sidebarItemsBySlug: cache.sidebarItemsBySlug,
    status: {
      configured: true,
      connected: cache.connected,
      host: cache.host,
      discoveredSlugs: cache.discoveredSlugs,
      lastFetchedAt: cache.fetchedAt,
      ...(cache.error ? { error: cache.error } : {}),
    },
  };
}

const unconfiguredPayload: WorkspaceMcpAppsPayload = {
  pages: [],
  sidebarItemsBySlug: {},
  status: {
    configured: false,
    connected: false,
    host: "",
    discoveredSlugs: [],
    lastFetchedAt: 0,
  },
};

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const mcpClient = yield* WorkspaceMcpClient.WorkspaceMcpClient;
  const envToken = yield* Config.option(Config.Redacted("T3CODE_WORKSPACE_MCP_TOKEN")).pipe(
    Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
  );
  const eventsPubSub = yield* PubSub.unbounded<WorkspaceMcpEvent>();
  // Discovery stays cached only while the upstream notification stream is open, since only that
  // stream says when the list changes. The generation drops a fetch that raced an invalidation.
  const discoveryRef = yield* Ref.make<DiscoveryState>({
    cache: null,
    generation: 0,
    upstreamListening: false,
  });
  const activeSubscribersRef = yield* Ref.make(0);
  const upstreamHandle = yield* FiberHandle.make<void, never>();

  const invalidateDiscovery = Ref.update(discoveryRef, (state) => ({
    ...state,
    cache: null,
    generation: state.generation + 1,
  }));

  const setUpstreamListening = (upstreamListening: boolean) =>
    Ref.update(discoveryRef, (state) => ({
      cache: null,
      generation: state.generation + 1,
      upstreamListening,
    }));

  const currentEndpointConfig = settingsService.getSettings.pipe(
    Effect.mapError(
      (cause) =>
        new WorkspaceMcpRequestError({
          operation: "read-settings",
          reason: "transport",
          cause,
        }),
    ),
    Effect.flatMap((settings) =>
      WorkspaceMcpClient.resolveEndpointConfig(secretResolver, envToken, settings.workspaceMcp),
    ),
  );

  const requireEndpointConfig = currentEndpointConfig.pipe(
    Effect.mapError((cause) => new WorkspaceMcpError({ reason: "request-failed", cause })),
    Effect.filterOrFail(
      (cfg): cfg is McpEndpointConfig => cfg !== null,
      () => new WorkspaceMcpError({ reason: "not-configured" }),
    ),
  );

  const discoverWorkspaceApps = Effect.fn("WorkspaceMcpApps.discover")(function* (
    cfg: McpEndpointConfig,
    forceRefresh: boolean,
  ) {
    const workspaceKey = workspaceMcpKey(cfg.mcpUrl);
    const snapshot = yield* Ref.get(discoveryRef);
    if (
      !forceRefresh &&
      snapshot.upstreamListening &&
      snapshot.cache !== null &&
      snapshot.cache.workspaceKey === workspaceKey
    ) {
      return snapshot.cache;
    }
    const now = yield* Clock.currentTimeMillis;
    const generation = snapshot.generation;
    const result = yield* mcpClient.request(cfg, "resources/list", {}).pipe(
      Effect.map((res): DiscoveryCache => {
        const resources = Array.isArray(res.resources) ? res.resources : [];
        const { apps, sidebarItemsBySlug } = parseWorkspaceMcpResources(resources);
        const discoveredSlugs = apps.map((app) => app.slug).sort((a, b) => a.localeCompare(b));
        return {
          fetchedAt: now,
          connected: true,
          host: cfg.hostLabel,
          workspaceKey,
          discoveredSlugs,
          apps,
          sidebarItemsBySlug,
        };
      }),
      Effect.catch((err) =>
        Effect.succeed<DiscoveryCache>({
          fetchedAt: now,
          connected: false,
          host: cfg.hostLabel,
          workspaceKey,
          discoveredSlugs: [],
          apps: [],
          sidebarItemsBySlug: {},
          error: err.message,
        }),
      ),
    );
    yield* Ref.update(discoveryRef, (current) =>
      current.generation === generation ? { ...current, cache: result } : current,
    );
    return result;
  });

  const mcpCallWorkspaceTool = Effect.fn("WorkspaceMcpApps.invokeTool")(function* (
    cfg: McpEndpointConfig,
    slug: string,
    name: string,
    args: Record<string, unknown>,
  ): Effect.fn.Return<McpAppCallToolResult, WorkspaceMcpRequestError> {
    const result = yield* mcpClient.request(cfg, "tools/call", {
      name: "call",
      arguments: {
        calls: [{ path: `tools["${slug}"].${name}`, input: args }],
      },
    });

    if (result.isError) {
      const content = Array.isArray(result.content) ? result.content : [];
      const firstText = content.find(
        (entry): entry is { text: string } =>
          Predicate.isObject(entry) && typeof entry.text === "string",
      )?.text;
      return {
        isError: true,
        content: [{ type: "text", text: firstText ?? "Workspace MCP tool call failed" }],
      };
    }

    const structured = result.structuredContent as
      | { execution?: { value?: ReadonlyArray<ExecutorCallResultEntry> } }
      | undefined;
    let entries = structured?.execution?.value;
    if (!Array.isArray(entries)) {
      const content = Array.isArray(result.content) ? result.content : [];
      const firstText = content.find(
        (entry): entry is { text: string } =>
          Predicate.isObject(entry) && typeof entry.text === "string",
      )?.text;
      if (firstText) {
        const parsed = yield* decodeUnknownJson(firstText).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const parsedRecord = parsed as
          | { execution?: { value?: ReadonlyArray<ExecutorCallResultEntry> } }
          | undefined;
        entries = parsedRecord?.execution?.value;
      }
    }

    const entry = Array.isArray(entries) ? entries[0] : undefined;
    if (!entry || entry.ok === false) {
      const message =
        entry && entry.error !== undefined
          ? typeof entry.error === "string"
            ? entry.error
            : yield* encodeUnknownJson(entry.error).pipe(
                Effect.orElseSucceed(() => String(entry.error)),
              )
          : `Tool call failed: ${slug}.${name}`;
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }

    if (!name.endsWith(".list") && !name.endsWith(".search")) {
      yield* invalidateDiscovery;
    }

    const serializedValue = yield* encodeUnknownJson(entry.value).pipe(
      Effect.orElseSucceed(() => "null"),
    );
    return {
      content: [{ type: "text", text: serializedValue }],
      structuredContent: entry.value,
    };
  });

  const upstreamSseAttempt = Effect.gen(function* () {
    const cfg = yield* currentEndpointConfig.pipe(Effect.orElseSucceed(() => null));
    if (cfg === null) return "unconfigured" as const;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const sid = yield* mcpClient.ensureSession(cfg);
        let req = HttpClientRequest.get(cfg.mcpUrl).pipe(
          HttpClientRequest.setHeader("accept", "text/event-stream"),
        );
        if (cfg.token) {
          req = HttpClientRequest.setHeader(req, "authorization", `Bearer ${cfg.token}`);
        }
        if (sid) {
          req = HttpClientRequest.setHeader(req, "mcp-session-id", sid);
        }
        const res = yield* httpClient.execute(req);
        if (res.status < 200 || res.status >= 300) {
          yield* mcpClient.clearSession;
          return "retry" as const;
        }
        // A list fetched before the stream opened, or while it was down, may have missed a change.
        yield* setUpstreamListening(true);
        const openedTs = yield* Clock.currentTimeMillis;
        yield* PubSub.publish(eventsPubSub, { type: "resources_changed" as const, ts: openedTs });
        yield* res.stream.pipe(
          Stream.decodeText(),
          SseDecode.decodeSseStream,
          Stream.runForEach((event) =>
            event.data.includes("notifications/resources/list_changed")
              ? Effect.gen(function* () {
                  yield* invalidateDiscovery;
                  const ts = yield* Clock.currentTimeMillis;
                  yield* PubSub.publish(eventsPubSub, { type: "resources_changed" as const, ts });
                })
              : Effect.void,
          ),
        );
        return "ended" as const;
      }),
    ).pipe(
      Effect.catch(() => mcpClient.clearSession.pipe(Effect.as("retry" as const))),
      Effect.ensuring(setUpstreamListening(false)),
    );
  });

  const upstreamSseLoop = upstreamSseAttempt.pipe(
    Effect.repeat({
      schedule: Schedule.spaced(Duration.seconds(2)),
      while: (outcome) =>
        outcome === "unconfigured"
          ? false
          : Ref.get(activeSubscribersRef).pipe(Effect.map((count) => count > 0)),
    }),
    Effect.asVoid,
  );

  const ensureUpstreamSse = Effect.gen(function* () {
    const cfg = yield* currentEndpointConfig.pipe(Effect.orElseSucceed(() => null));
    if (cfg === null) return;
    yield* FiberHandle.run(upstreamHandle, upstreamSseLoop, { onlyIfMissing: true });
  });

  // A policy or settings change to the endpoint drops the old session and tells clients to
  // rediscover, without a server restart.
  let lastWorkspaceMcp: ServerSettings["workspaceMcp"] | undefined =
    yield* settingsService.getSettings.pipe(
      Effect.map((settings) => settings.workspaceMcp),
      Effect.catchCause(() => Effect.undefined),
    );
  yield* settingsService.streamChanges.pipe(
    Stream.runForEach((settings) =>
      Effect.gen(function* () {
        const next = settings.workspaceMcp;
        if (Equal.equals(next, lastWorkspaceMcp)) return;
        lastWorkspaceMcp = next;
        yield* mcpClient.clearSession;
        yield* invalidateDiscovery;
        yield* FiberHandle.clear(upstreamHandle);
        const ts = yield* Clock.currentTimeMillis;
        yield* PubSub.publish(eventsPubSub, { type: "resources_changed" as const, ts });
        if ((yield* Ref.get(activeSubscribersRef)) > 0) {
          yield* ensureUpstreamSse;
        }
      }),
    ),
    Effect.forkScoped,
  );

  const listPages = Effect.fn("WorkspaceMcpApps.listPages")(function* (
    input?: WorkspaceMcpListPagesInput,
  ) {
    const resolved = yield* Effect.result(currentEndpointConfig);
    if (resolved._tag === "Failure") {
      return {
        ...unconfiguredPayload,
        status: {
          ...unconfiguredPayload.status,
          configured: true,
          error: resolved.failure.message,
        },
      };
    }
    const cfg = resolved.success;
    if (cfg === null) return unconfiguredPayload;
    const cache = yield* discoverWorkspaceApps(cfg, input?.refresh === true);
    return buildWorkspaceAppsPayload(cache);
  });

  const readUiDocument = Effect.fn("WorkspaceMcpApps.readUiDocument")(function* (input: {
    readonly slug: string;
    readonly workspace?: string | null;
    readonly version?: string | null;
    readonly revision?: string | null;
  }) {
    const cfg = yield* requireEndpointConfig;
    const slug = input.slug.trim();
    if (!slug) {
      return yield* new WorkspaceMcpError({ reason: "invalid-input" });
    }
    const cache = yield* discoverWorkspaceApps(cfg, false);
    const appEntry = cache.apps.find((entry) => entry.slug === slug);
    if (!appEntry) {
      return yield* new WorkspaceMcpError({ reason: "unknown-app", slug });
    }
    const result = yield* readWorkspaceMcpAppHtml(mcpClient.request, cfg, appEntry.uri).pipe(
      Effect.mapError((cause) => new WorkspaceMcpError({ reason: "request-failed", slug, cause })),
    );
    // Cache only what the URL names: the version just read, from the endpoint configured now.
    const immutable =
      result.version !== undefined &&
      input.version === result.version &&
      input.workspace === workspaceMcpKey(cfg.mcpUrl) &&
      input.revision === UI_DOCUMENT_REVISION;
    return { html: result.html, immutable };
  });

  const callTool = Effect.fn("WorkspaceMcpApps.callTool")(function* (
    input: WorkspaceMcpCallToolInput,
  ) {
    const cfg = yield* requireEndpointConfig;
    // A frame loaded for another endpoint must not reach this one through a shared slug.
    if (input.workspace !== workspaceMcpKey(cfg.mcpUrl)) {
      return yield* new WorkspaceMcpError({ reason: "workspace-mismatch" });
    }
    const slug = input.slug.trim();
    const name = input.name.trim();
    if (!slug || !TOOL_NAME_RE.test(name)) {
      return yield* new WorkspaceMcpError({ reason: "invalid-input" });
    }
    const cache = yield* discoverWorkspaceApps(cfg, false);
    if (!cache.discoveredSlugs.includes(slug)) {
      return yield* new WorkspaceMcpError({ reason: "unknown-app", slug });
    }
    return yield* mcpCallWorkspaceTool(cfg, slug, name, input.arguments).pipe(
      Effect.catch((err) =>
        Effect.succeed<McpAppCallToolResult>({
          isError: true,
          content: [{ type: "text", text: err.message }],
        }),
      ),
    );
  });

  const subscribeEvents: Stream.Stream<WorkspaceMcpEvent> = Stream.unwrap(
    Effect.acquireRelease(
      Effect.gen(function* () {
        const ts = yield* Clock.currentTimeMillis;
        // Subscribe before the upstream stream can open, so its catch-up event is not lost.
        const subscription = yield* PubSub.subscribe(eventsPubSub);
        yield* Ref.update(activeSubscribersRef, (count) => count + 1);
        yield* ensureUpstreamSse;
        return Stream.concat(
          Stream.succeed<WorkspaceMcpEvent>({ type: "connected", ts }),
          Stream.fromSubscription(subscription),
        );
      }),
      () =>
        Ref.updateAndGet(activeSubscribersRef, (count) => Math.max(0, count - 1)).pipe(
          Effect.flatMap((count) =>
            count === 0 ? FiberHandle.clear(upstreamHandle) : Effect.void,
          ),
        ),
    ),
  );

  return WorkspaceMcpApps.of({
    listPages,
    readUiDocument,
    callTool,
    subscribeEvents,
  });
});

export const layer = Layer.effect(WorkspaceMcpApps, make);
