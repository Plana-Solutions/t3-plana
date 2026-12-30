// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ServerSettings from "../serverSettings.ts";
import { appEventTask } from "./appEventTask.ts";
import { McpAppPages, type McpAppPagesResolvedServer } from "./McpAppPages.ts";

const MCP_APP_EVENTS_WEBHOOK_PATH = "/api/mcp-apps/events";
const MCP_EVENTS_PROTOCOL_VERSION = "2026-07-28";
const WEBHOOK_MAX_AGE_SECONDS = 300;
const RENEW_LEAD_MS = 60_000;
const MIN_RENEW_DELAY_MS = 10_000;
const DEFAULT_RENEW_DELAY_MS = 15 * 60_000;
const RETRY_DELAY_MS = 15_000;
const MAX_SEEN_TOOL_IDS = 512;
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export type MatchedMcpToolCall = { readonly matched: true; readonly app?: string };

function executorCallApp(input: unknown, reads?: ReadonlySet<string>): string | undefined | false {
  if (!Predicate.isObject(input)) return undefined;
  const calls = Array.isArray(input.calls) ? input.calls : [input.calls];
  let app: string | undefined;
  let allReads = true;
  for (const call of calls) {
    if (!Predicate.isObject(call) || typeof call.path !== "string") return undefined;
    const match = /^tools(?:\.([\w-]+)|\["([\w-]+)"\])(\.[\w$]+(?:\.[\w$]+)*)$/u.exec(call.path);
    const slug = match?.[1] ?? match?.[2];
    if (!slug || slug === "executor" || (app !== undefined && app !== slug)) return undefined;
    app = slug;
    if (!reads?.has(slug + match?.[3])) allReads = false;
  }
  return app && allReads ? false : app;
}

/**
 * Matches a provider tool name like `mcp__executor__linear.create_issue` against the
 * configured `mcpAppPages.server` name (allowing `-` → `_` normalization by providers).
 */
export function matchMcpAppPageToolCall(
  serverName: string,
  toolName: string,
  input?: unknown,
  reads?: ReadonlySet<string>,
): MatchedMcpToolCall | { readonly matched: false } {
  const normalizedServer = serverName.trim();
  if (normalizedServer.length === 0) return { matched: false };
  const prefixes = new Set([
    `${normalizedServer}.`,
    `mcp__${normalizedServer}__`,
    `mcp__${normalizedServer.replaceAll("-", "_")}__`,
  ]);
  for (const prefix of prefixes) {
    if (!toolName.startsWith(prefix)) continue;
    const inner = toolName.slice(prefix.length);
    if (inner.length === 0) return { matched: false };
    if (normalizedServer === "executor") {
      if (inner === "search" || inner === "describe" || inner === "skills") {
        return { matched: false };
      }
      if (inner === "call") {
        const app = executorCallApp(input, reads);
        if (app === false) return { matched: false };
        return app ? { matched: true, app } : { matched: true };
      }
      if (inner.startsWith("executor.")) return { matched: true };
    }
    if (reads?.has(inner)) return { matched: false };
    const dot = inner.indexOf(".");
    if (dot > 0) {
      return { matched: true, app: inner.slice(0, dot) };
    }
    return { matched: true };
  }
  return { matched: false };
}

export function signStandardWebhook(input: {
  readonly secret: string;
  readonly webhookId: string;
  readonly webhookTimestamp: string;
  readonly rawBody: string;
}): string {
  const key = Buffer.from(input.secret.replace(/^whsec_/, ""), "base64");
  const digest = NodeCrypto.createHmac("sha256", key)
    .update(`${input.webhookId}.${input.webhookTimestamp}.${input.rawBody}`)
    .digest("base64");
  return `v1,${digest}`;
}

function verifyStandardWebhook(input: {
  readonly secret: string;
  readonly webhookId: string | undefined;
  readonly webhookTimestamp: string | undefined;
  readonly webhookSignature: string | undefined;
  readonly rawBody: string;
  readonly nowSeconds: number;
}): boolean {
  const { webhookId, webhookTimestamp, webhookSignature, nowSeconds } = input;
  if (!webhookId || !webhookTimestamp || !webhookSignature || !/^\d+$/.test(webhookTimestamp)) {
    return false;
  }
  const ts = Number(webhookTimestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > WEBHOOK_MAX_AGE_SECONDS) return false;
  const expectedBuf = Buffer.from(
    signStandardWebhook({ ...input, webhookId, webhookTimestamp }).slice(3),
    "utf8",
  );
  return webhookSignature.split(/\s+/).some((part) => {
    if (!part.startsWith("v1,")) return false;
    const buf = Buffer.from(part.slice(3), "utf8");
    return buf.length === expectedBuf.length && NodeCrypto.timingSafeEqual(buf, expectedBuf);
  });
}

function extractAppFromEventPayload(payload: unknown): string | undefined {
  if (!Predicate.isObject(payload)) return undefined;
  for (const obj of [payload, payload.data, payload.payload, payload.event]) {
    if (Predicate.isObject(obj) && typeof obj.app === "string" && obj.app.trim()) {
      return obj.app.trim();
    }
  }
  return undefined;
}

const isJsonRpcReply = (v: unknown, id?: number) =>
  Predicate.isObject(v) &&
  ("result" in v || "error" in v) &&
  (id === undefined || v.id === id || v.id == null);

// A retry field is a reconnect hint. It must not end a healthy MCP subscription.
const sseMessages = <E>(stream: Stream.Stream<Uint8Array, E>) => {
  const messages: Array<unknown> = [];
  const parser = Sse.makeParser((event) => {
    if (event._tag === "Event") {
      const parsed = decodeUnknownJson(event.data);
      if (Option.isSome(parsed)) messages.push(parsed.value);
    }
  });
  return stream.pipe(
    Stream.decodeText(),
    Stream.concat(Stream.make("\n\n")),
    Stream.mapEffect((chunk) => {
      const error = parser.feed(chunk);
      return error ? Effect.fail(error) : Effect.succeed(messages.splice(0));
    }),
    Stream.flattenIterable,
  );
};

const parseJsonRpcText = (text: string): unknown => {
  const direct = decodeUnknownJson(text);
  if (Option.isSome(direct)) return direct.value;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const parsed = decodeUnknownJson(line.slice(5));
    if (Option.isSome(parsed)) return parsed.value;
  }
  return undefined;
};

function isUnsupportedSubscribeResponse(status: number, body: unknown): boolean {
  if (status === 400 || status === 404 || status === 405 || status === 501) return true;
  if (!Predicate.isObject(body) || !Predicate.isObject(body.error)) return false;
  const msg = typeof body.error.message === "string" ? body.error.message.toLowerCase() : "";
  return (
    body.error.code === -32601 || msg.includes("method not found") || msg.includes("not supported")
  );
}

const statelessRequest = (
  server: McpAppPagesResolvedServer,
  id: number,
  method: string,
  params: Record<string, unknown>,
) =>
  HttpClientRequest.post(server.url).pipe(
    HttpClientRequest.setHeaders({
      ...server.headers,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_EVENTS_PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    }),
    HttpClientRequest.bodyJsonUnsafe({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_EVENTS_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "t3-code", version: "1.0.0" },
        },
      },
    }),
  );

interface ActiveSubscription {
  readonly server: McpAppPagesResolvedServer;
  readonly webhookUrl: string;
  readonly secret: string;
  readonly unsubscribe: Record<string, unknown>;
  readonly renewAtMs: number;
}

export interface McpAppEventsOptions {
  readonly resolvePublicBaseUrl?: Effect.Effect<string | null>;
  readonly task?: Effect.Success<typeof appEventTask>;
}

export class McpAppEvents extends Context.Service<
  McpAppEvents,
  {
    readonly handleWebhook: (input: {
      readonly rawBody: string;
      readonly webhookId: string | undefined;
      readonly webhookTimestamp: string | undefined;
      readonly webhookSignature: string | undefined;
    }) => Effect.Effect<{ readonly status: number; readonly body: unknown }>;
    readonly syncSubscription: Effect.Effect<void>;
  }
>()("t3/mcpApps/McpAppEvents") {}

export const makeMcpAppEvents = Effect.fn("McpAppEvents.make")(function* (
  options: McpAppEventsOptions = {},
) {
  const pages = yield* McpAppPages;
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const endpointRuntime = yield* Effect.serviceOption(
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  );
  const publicUrlOverride = yield* Config.String("T3CODE_PUBLIC_URL").pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
  );

  const resolvePublicBaseUrl: Effect.Effect<string | null> =
    options.resolvePublicBaseUrl ??
    Effect.gen(function* () {
      const override = publicUrlOverride.trim().replace(/\/+$/, "");
      if (override.startsWith("https://")) return override;
      if (Option.isNone(endpointRuntime)) return null;
      const hostname = (yield* endpointRuntime.value.inspectConnector.pipe(
        Effect.orElseSucceed(() => null),
      ))?.hostname?.trim();
      return hostname ? `https://${hostname}` : null;
    });

  // Layer 1: Watch completed agent MCP tool calls targeting `mcpAppPages.server`.
  const seenToolIds = new Set<string>();
  const startSequence = yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
  yield* eventSink.stream({ afterSequence: startSequence, eventType: "turn-item.updated" }).pipe(
    Stream.runForEach(({ event }) => {
      if (
        event.type !== "turn-item.updated" ||
        event.payload.type !== "dynamic_tool" ||
        event.payload.completedAt === null ||
        event.payload.toolName === null
      ) {
        return Effect.void;
      }
      const { id, toolName, input } = event.payload;
      return settings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap(
          Effect.fnUntraced(function* (current) {
            const serverName = current?.mcpAppPages.server;
            if (!serverName) return;
            const match = matchMcpAppPageToolCall(
              serverName,
              toolName,
              input,
              yield* pages.knownReads(serverName),
            );
            if (!match.matched || seenToolIds.has(id)) return;
            seenToolIds.add(id);
            if (seenToolIds.size > MAX_SEEN_TOOL_IDS) {
              seenToolIds.delete(seenToolIds.values().next().value!);
            }
            yield* pages.notifyChanged(match.app);
          }),
        ),
      );
    }),
    Effect.ignoreCause,
    Effect.forkScoped,
  );

  // Layer 2 (webhooks) + Layer 3 (SSE tools/list_changed)
  const syncLock = yield* Semaphore.make(1);
  const unsupportedFingerprints = new Set<string>();
  const unsupportedListeners = new Set<string>();
  // The sync can clear the timer, so run it on the change stream instead of the timer fiber.
  const renewals = yield* Queue.dropping<void>(1);
  const renewHandle = yield* FiberHandle.make<void, never>();
  const listener = yield* FiberHandle.make<void, never>();
  let active: ActiveSubscription | undefined;
  let pending: Pick<ActiveSubscription, "server" | "secret"> | undefined;
  let listeningTo: string | undefined;
  let nextRpcId = 1;

  const execMcp = <A, E>(effect: Effect.Effect<A, E>, timeout: Duration.Input) =>
    effect.pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(timeout),
    );

  const postJsonRpc = (
    server: McpAppPagesResolvedServer,
    method: string,
    params: Record<string, unknown>,
    timeout: Duration.Input,
  ) =>
    execMcp(
      Effect.gen(function* () {
        const id = nextRpcId++;
        const res = yield* http.execute(statelessRequest(server, id, method, params));
        const body = (res.headers["content-type"]?.toLowerCase() ?? "").includes(
          "text/event-stream",
        )
          ? yield* sseMessages(res.stream).pipe(
              Stream.filter((msg) => isJsonRpcReply(msg, id)),
              Stream.runHead,
              Effect.map(Option.getOrUndefined),
            )
          : parseJsonRpcText(yield* res.text);
        return { status: res.status, body };
      }),
      timeout,
    );

  const unsubscribeCurrent = Effect.gen(function* () {
    yield* FiberHandle.clear(renewHandle);
    const current = active;
    active = undefined;
    pending = undefined;
    if (!current) return;
    yield* postJsonRpc(current.server, "events/unsubscribe", current.unsubscribe, "5 seconds").pipe(
      Effect.ignoreCause,
    );
  });

  const scheduleNextSync = (delayMs: number) =>
    FiberHandle.run(
      renewHandle,
      Effect.sleep(Duration.millis(delayMs)).pipe(
        Effect.andThen(Queue.offer(renewals, undefined)),
        Effect.asVoid,
      ),
    );

  const syncWebhook = Effect.fn("McpAppEvents.syncWebhook")(function* (
    server: McpAppPagesResolvedServer,
  ) {
    if (unsupportedFingerprints.has(server.fingerprint)) {
      if (active) yield* unsubscribeCurrent;
      return;
    }
    const publicBaseUrl = yield* resolvePublicBaseUrl;
    if (!publicBaseUrl?.startsWith("https://")) {
      if (active) yield* unsubscribeCurrent;
      return yield* scheduleNextSync(RETRY_DELAY_MS);
    }
    const webhookUrl = `${publicBaseUrl}${MCP_APP_EVENTS_WEBHOOK_PATH}`;
    const nowMs = yield* Clock.currentTimeMillis;
    const same =
      active?.server.fingerprint === server.fingerprint && active.webhookUrl === webhookUrl;
    if (same && active && nowMs < active.renewAtMs)
      return yield* scheduleNextSync(active.renewAtMs - nowMs);
    // Executor cannot replay events missed between unsubscribe and subscribe.
    if (active && (!same || options.task?.serverUrl !== server.url)) yield* unsubscribeCurrent;
    const secret = active?.secret ?? `whsec_${NodeCrypto.randomBytes(32).toString("base64")}`;
    pending = { secret, server };
    const subscribed = yield* postJsonRpc(
      server,
      "events/subscribe",
      {
        name: "executor.app_event",
        arguments: {},
        delivery: { mode: "webhook", url: webhookUrl, secret },
      },
      "15 seconds",
    ).pipe(Effect.result);
    pending = undefined;
    if (Result.isFailure(subscribed)) return yield* scheduleNextSync(RETRY_DELAY_MS);

    const { status, body } = subscribed.success;
    if (isUnsupportedSubscribeResponse(status, body)) {
      unsupportedFingerprints.add(server.fingerprint);
      if (active) yield* unsubscribeCurrent;
      return;
    }
    const result =
      Predicate.isObject(body) && Predicate.isObject(body.result) ? body.result : undefined;
    // Current Executor identifies the subscription by event, filters and callback URL.
    const unsubscribe =
      typeof result?.id === "string" && result.id
        ? {
            name: "executor.app_event",
            arguments: {},
            delivery: { mode: "webhook", url: webhookUrl },
          }
        : typeof result?.subscriptionId === "string" && result.subscriptionId
          ? { subscriptionId: result.subscriptionId }
          : undefined;
    if (status < 200 || status >= 300 || !unsubscribe) {
      return yield* scheduleNextSync(RETRY_DELAY_MS);
    }
    const rawRefresh =
      typeof result?.refreshBefore === "string"
        ? Date.parse(result.refreshBefore)
        : typeof result?.refreshBefore === "number"
          ? result.refreshBefore
          : Number.NaN;
    const delay = Number.isFinite(rawRefresh)
      ? Math.max(MIN_RENEW_DELAY_MS, rawRefresh - nowMs - RENEW_LEAD_MS)
      : DEFAULT_RENEW_DELAY_MS;
    active = { server, webhookUrl, secret, unsubscribe, renewAtMs: nowMs + delay };
    yield* scheduleNextSync(delay);
  });

  const listenLoop = Effect.fn("McpAppEvents.listenLoop")(function* (
    initial: McpAppPagesResolvedServer,
  ) {
    let server = initial;
    for (let reconnecting = false; ; reconnecting = true) {
      const outcome = yield* Effect.gen(function* () {
        const res = yield* execMcp(
          http.execute(
            statelessRequest(server, nextRpcId++, "subscriptions/listen", {
              notifications: { toolsListChanged: true },
            }),
          ),
          "15 seconds",
        );
        const ct = res.headers["content-type"]?.toLowerCase() ?? "";
        if (res.status < 200 || res.status >= 300 || !ct.includes("text/event-stream")) {
          const body = parseJsonRpcText(yield* res.text.pipe(Effect.timeout("15 seconds")));
          if (res.status === 401 || res.status === 403) return "denied" as const;
          return isUnsupportedSubscribeResponse(res.status, body)
            ? ("unsupported" as const)
            : ("ended" as const);
        }
        // Only preserve discoveries started after the subscription headers were accepted.
        const listenStartedAt = yield* Clock.currentTimeMillis;
        // The catalog may have changed while the event stream was disconnected.
        const rotated = yield* pages.watchCatalog(server, listenStartedAt);
        if (reconnecting) yield* pages.notifyCatalogChanged;
        const notifications = sseMessages(res.stream).pipe(
          Stream.filter(
            (msg) => Predicate.isObject(msg) && msg.method === "notifications/tools/list_changed",
          ),
          Stream.tap(() => pages.invalidateCatalog),
          Stream.debounce("250 millis"),
          Stream.runForEach(() => pages.notifyCatalogChanged),
          Effect.as("ended" as const),
        );
        return yield* Effect.raceFirst(notifications, rotated.pipe(Effect.as("rotated" as const)));
      }).pipe(
        Effect.scoped,
        Effect.catchCause(() => Effect.succeed("ended" as const)),
      );
      if (outcome === "unsupported") {
        unsupportedListeners.add(server.fingerprint);
        return;
      }
      if (outcome === "rotated") {
        const next = yield* pages.resolveActiveServer;
        if (!next || next.fingerprint !== initial.fingerprint) return;
        server = next;
        continue;
      }
      const refusedHeaders = outcome === "denied" ? server.headers : undefined;
      do {
        yield* Effect.sleep(Duration.millis(RETRY_DELAY_MS));
        const next = yield* pages.resolveActiveServer;
        if (!next || next.fingerprint !== initial.fingerprint) return;
        server = next;
      } while (Equal.equals(server.headers, refusedHeaders));
    }
  });

  const syncSubscription: Effect.Effect<void> = syncLock.withPermits(1)(
    Effect.gen(function* () {
      const viewing = (yield* pages.activeSubscriberCount) > 0;
      const resolved = viewing || options.task ? yield* pages.resolveActiveServer : undefined;
      const server = viewing ? resolved : undefined;
      if (!server || unsupportedListeners.has(server.fingerprint)) {
        yield* FiberHandle.clear(listener);
      } else if (
        listeningTo !== server.fingerprint ||
        Option.isNone(yield* FiberHandle.get(listener))
      ) {
        yield* FiberHandle.clear(listener);
        listeningTo = server.fingerprint;
        yield* FiberHandle.run(listener, listenLoop(server));
      }
      if (options.task && !resolved) {
        if (active) {
          const configured = yield* pages.activeServer;
          if (
            configured?.fingerprint !== active.server.fingerprint ||
            configured.url !== options.task.serverUrl
          )
            yield* unsubscribeCurrent;
        }
        yield* scheduleNextSync(RETRY_DELAY_MS);
      } else if (resolved && (viewing || resolved.url === options.task?.serverUrl)) {
        yield* syncWebhook(resolved);
      } else {
        yield* unsubscribeCurrent;
      }
    }),
  );

  yield* Effect.addFinalizer(() =>
    FiberHandle.clear(listener).pipe(Effect.andThen(unsubscribeCurrent)),
  );

  yield* Stream.merge(pages.activeSubscriberChanges, Stream.unwrap(settings.subscribeChanges)).pipe(
    Stream.merge(Stream.fromQueue(renewals)),
    Stream.runForEach(() => syncSubscription),
    Effect.ignoreCause,
    Effect.forkScoped,
  );
  return McpAppEvents.of({
    syncSubscription,
    handleWebhook: Effect.fn("McpAppEvents.handleWebhook")(function* (input) {
      if (!active && !pending) {
        return { status: 401, body: { error: "No active event subscription" } };
      }
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const source = [active, pending].find(
        (item) => item && verifyStandardWebhook({ ...input, secret: item.secret, nowSeconds }),
      );
      if (!source) {
        return { status: 401, body: { error: "Invalid webhook signature" } };
      }
      const parsed = decodeUnknownJson(input.rawBody);
      if (Option.isNone(parsed) || !Predicate.isObject(parsed.value)) {
        return { status: 400, body: { error: "Invalid JSON payload" } };
      }
      if (parsed.value.type === "verification" && typeof parsed.value.challenge === "string") {
        return { status: 200, body: { challenge: parsed.value.challenge } };
      }
      yield* pages.notifyChanged(extractAppFromEventPayload(parsed.value));
      if (options.task && source.server.url === options.task.serverUrl) {
        if (!(yield* options.task.deliver(parsed.value, input.rawBody))) {
          return { status: 503, body: { error: "Task delivery unavailable" } };
        }
      }
      return { status: 200, body: { ok: true } };
    }),
  });
});

export const layer = Layer.effect(
  McpAppEvents,
  appEventTask.pipe(Effect.flatMap((task) => makeMcpAppEvents({ task }))),
);

export const routeLayer = Layer.unwrap(
  Effect.map(McpAppEvents, (events) =>
    HttpRouter.add(
      "POST",
      MCP_APP_EVENTS_WEBHOOK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const result = yield* events.handleWebhook({
          rawBody: yield* request.text.pipe(Effect.orElseSucceed(() => "")),
          webhookId: request.headers["webhook-id"],
          webhookTimestamp: request.headers["webhook-timestamp"],
          webhookSignature: request.headers["webhook-signature"],
        });
        return yield* HttpServerResponse.json(result.body, { status: result.status });
      }).pipe(Effect.orDie),
    ),
  ),
);
