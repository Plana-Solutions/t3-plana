// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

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

export function matchMcpAppPageToolCall(
  serverName: string,
  toolName: string,
): MatchedMcpToolCall | { readonly matched: false } {
  const s = serverName.trim();
  if (!s) return { matched: false };
  for (const prefix of new Set([`${s}.`, `mcp__${s}__`, `mcp__${s.replaceAll("-", "_")}__`])) {
    if (!toolName.startsWith(prefix)) continue;
    const inner = toolName.slice(prefix.length);
    if (!inner) return { matched: false };
    const dot = inner.indexOf(".");
    return dot > 0 ? { matched: true, app: inner.slice(0, dot) } : { matched: true };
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

const decodeSseData = (line: string) =>
  line.startsWith("data:")
    ? Option.getOrUndefined(decodeUnknownJson(line.slice(5).trim()))
    : undefined;

const parseJsonRpcText = (text: string): unknown => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const direct = decodeUnknownJson(trimmed);
  if (Option.isSome(direct)) return direct.value;
  for (const line of trimmed.split(/\r?\n/)) {
    const parsed = decodeSseData(line);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
};

const readJsonRpcSseBody = Effect.fn("McpAppEvents.readJsonRpcSseBody")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  id: number,
) {
  let dataLines: Array<string> = [];
  let matched: unknown;
  const flush = () => {
    if (dataLines.length === 0) return false;
    const parsed = Option.getOrUndefined(decodeUnknownJson(dataLines.join("\n").trim()));
    dataLines = [];
    if (isJsonRpcReply(parsed, id)) {
      matched = parsed;
      return true;
    }
    return false;
  };
  yield* stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.takeUntil((line) => {
      if (line === "") return flush();
      if (!line.startsWith("data:")) return false;
      const chunk = line.slice(5).trimStart();
      const direct = Option.getOrUndefined(decodeUnknownJson(chunk));
      if (isJsonRpcReply(direct, id)) {
        matched = direct;
        return true;
      }
      dataLines.push(chunk);
      return false;
    }),
    Stream.runDrain,
  );
  if (matched === undefined) flush();
  return matched;
});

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
  readonly subscriptionId: string;
  readonly renewAtMs: number;
}

export interface McpAppEventsOptions {
  readonly resolvePublicBaseUrl?: Effect.Effect<string | null>;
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
      const { id, toolName } = event.payload;
      return settings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((current) => {
          const match = matchMcpAppPageToolCall(current?.mcpAppPages.server ?? "", toolName);
          if (!match.matched || seenToolIds.has(id)) return Effect.void;
          seenToolIds.add(id);
          if (seenToolIds.size > MAX_SEEN_TOOL_IDS) {
            seenToolIds.delete(seenToolIds.values().next().value!);
          }
          return pages.notifyChanged(match.app);
        }),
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
  let pendingSecret: string | undefined;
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
          ? yield* readJsonRpcSseBody(res.stream, id)
          : parseJsonRpcText(yield* res.text);
        return { status: res.status, body };
      }),
      timeout,
    );

  const unsubscribeCurrent = Effect.gen(function* () {
    yield* FiberHandle.clear(renewHandle);
    const current = active;
    active = pendingSecret = undefined;
    if (!current) return;
    yield* postJsonRpc(
      current.server,
      "events/unsubscribe",
      { subscriptionId: current.subscriptionId },
      "5 seconds",
    ).pipe(Effect.ignoreCause);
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
    if (
      active &&
      active.server.fingerprint === server.fingerprint &&
      active.webhookUrl === webhookUrl &&
      nowMs < active.renewAtMs
    ) {
      return;
    }
    if (active) yield* unsubscribeCurrent;

    const secret = `whsec_${NodeCrypto.randomBytes(32).toString("base64")}`;
    pendingSecret = secret;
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
    pendingSecret = undefined;
    if (Result.isFailure(subscribed)) return yield* scheduleNextSync(RETRY_DELAY_MS);

    const { status, body } = subscribed.success;
    if (isUnsupportedSubscribeResponse(status, body)) {
      unsupportedFingerprints.add(server.fingerprint);
      return;
    }
    const result =
      Predicate.isObject(body) && Predicate.isObject(body.result) ? body.result : undefined;
    const subscriptionId =
      typeof result?.subscriptionId === "string" && result.subscriptionId
        ? result.subscriptionId
        : undefined;
    if (status < 200 || status >= 300 || !subscriptionId) {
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
    active = { server, webhookUrl, secret, subscriptionId, renewAtMs: nowMs + delay };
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
        // The catalog may have changed while the event stream was disconnected.
        if (reconnecting) yield* pages.notifyCatalogChanged;
        yield* res.stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => {
            const msg = decodeSseData(line);
            return Predicate.isObject(msg) && msg.method === "notifications/tools/list_changed";
          }),
          Stream.debounce("250 millis"),
          Stream.runForEach(() => pages.notifyCatalogChanged),
        );
        return "ended" as const;
      }).pipe(Effect.catchCause(() => Effect.succeed("ended" as const)));
      if (outcome === "unsupported") {
        unsupportedListeners.add(server.fingerprint);
        return;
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
      const server =
        (yield* pages.activeSubscriberCount) > 0 ? yield* pages.resolveActiveServer : undefined;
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
      yield* server ? syncWebhook(server) : unsubscribeCurrent;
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
      const secrets = [active?.secret, pendingSecret].filter((s): s is string => s !== undefined);
      if (secrets.length === 0) {
        return { status: 401, body: { error: "No active event subscription" } };
      }
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      if (!secrets.some((secret) => verifyStandardWebhook({ ...input, secret, nowSeconds }))) {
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
      return { status: 200, body: { ok: true } };
    }),
  });
});

export const layer = Layer.effect(McpAppEvents, makeMcpAppEvents());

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
