import {
  DEFAULT_SERVER_SETTINGS,
  type McpAppPagesChangedEvent,
  type ServerSettings,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { appEventTask } from "./appEventTask.ts";
import {
  makeMcpAppEvents,
  matchMcpAppPageToolCall,
  signStandardWebhook,
  type McpAppEvents,
} from "./McpAppEvents.ts";
import { McpAppPages, type McpAppPagesResolvedServer } from "./McpAppPages.ts";

const TEST_SERVER: McpAppPagesResolvedServer = {
  name: "executor",
  fingerprint: "fp-executor-1",
  url: "https://executor.example.test/mcp",
  headers: { authorization: "Bearer test-token" },
};

const TEST_SETTINGS: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpAppPages: { server: "executor", hidden: [] },
};

function makeFakeMcpAppPages(server: McpAppPagesResolvedServer | undefined = TEST_SERVER) {
  return Effect.gen(function* () {
    const pubsub = yield* PubSub.unbounded<McpAppPagesChangedEvent>();
    const activeSubscribers = yield* SubscriptionRef.make(0);
    const notified: Array<McpAppPagesChangedEvent> = [];

    const service: McpAppPages["Service"] = {
      list: () => Effect.succeed({ _tag: "off" }),
      open: () => Effect.die("unused"),
      source: () => Effect.die("unused"),
      documentAllowed: () => Effect.succeed(false),
      watchCatalog: () => Effect.succeed(Effect.never),
      invalidateCatalog: Effect.void,
      knownReads: () => Effect.succeed(new Set<string>()),
      notifyCatalogChanged: Effect.sync(() => {
        notified.push({ catalog: true });
      }).pipe(Effect.andThen(PubSub.publish(pubsub, { catalog: true })), Effect.asVoid),
      notifyChanged: (app) => {
        const trimmed = app?.trim();
        const event: McpAppPagesChangedEvent =
          trimmed !== undefined && trimmed.length > 0 ? { app: trimmed } : {};
        notified.push(event);
        return PubSub.publish(pubsub, event).pipe(Effect.asVoid);
      },
      subscribeChanges: Stream.unwrap(
        Effect.acquireRelease(
          SubscriptionRef.update(activeSubscribers, (n) => n + 1),
          () => SubscriptionRef.update(activeSubscribers, (n) => Math.max(0, n - 1)),
        ).pipe(Effect.as(Stream.fromPubSub(pubsub))),
      ),
      activeSubscriberCount: SubscriptionRef.get(activeSubscribers),
      activeSubscriberChanges: SubscriptionRef.changes(activeSubscribers),
      resolveActiveServer: Effect.succeed(server),
      activeServer: Effect.die("unused"),
      callServerTool: () => Effect.die("unused"),
    };

    return { service, notified, activeSubscribers, pubsub };
  });
}

function makeFakeServerSettings(initial: ServerSettings = TEST_SETTINGS) {
  return Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<ServerSettings>();
    const service = {
      getSettings: Effect.succeed(initial),
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    } as unknown as ServerSettingsService["Service"];
    return { service, changes };
  });
}

function makeFakeEventSink() {
  return Effect.gen(function* () {
    const pubsub = yield* PubSub.unbounded<any>();
    const service = {
      latestSequence: () => Effect.succeed(0),
      stream: () => Stream.fromPubSub(pubsub),
    } as unknown as EventSink.EventSinkV2["Service"];
    return {
      service,
      publish: (event: unknown) => PubSub.publish(pubsub, event).pipe(Effect.asVoid),
    };
  });
}

function makeFakeHttpClient(
  handler: (input: {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body: any;
  }) =>
    | { readonly status: number; readonly body: unknown }
    | Promise<{ readonly status: number; readonly body: unknown }>,
  /** Answers `subscriptions/listen`, which a server without push refuses. */
  listen: (request: {
    readonly headers: Record<string, string>;
    readonly body: any;
  }) => Response = () =>
    new Response("{}", { status: 404, headers: { "content-type": "application/json" } }),
) {
  return HttpClient.make((request) =>
    Effect.promise(async () => {
      const rawBody =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const parsedBody = rawBody.length > 0 ? JSON.parse(rawBody) : undefined;
      if (parsedBody?.method === "subscriptions/listen") {
        return HttpClientResponse.fromWeb(
          request,
          listen({ headers: request.headers as Record<string, string>, body: parsedBody }),
        );
      }
      const result = await handler({
        url: request.url,
        method: request.method,
        headers: request.headers as Record<string, string>,
        body: parsedBody,
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
}

describe("matchMcpAppPageToolCall", () => {
  it("skips only Executor discovery and scopes known gateway batches", () => {
    for (const tool of ["search", "describe", "skills"]) {
      assert.deepEqual(matchMcpAppPageToolCall("executor", `mcp__executor__${tool}`), {
        matched: false,
      });
    }
    assert.deepEqual(matchMcpAppPageToolCall("another", "another.search"), { matched: true });
    const first = { path: 'tools["property-base"].cases.create', input: {} };
    const second = { path: "tools.property-base.properties.update", input: {} };
    const reads = new Set(["property-base.cases.get", "property-base.show_case"]);
    const read = { path: 'tools["property-base"].cases.get' };
    assert.deepEqual(
      matchMcpAppPageToolCall(
        "executor",
        "executor.call",
        { calls: [read, { path: "tools.property-base.show_case" }] },
        reads,
      ),
      { matched: false },
    );
    assert.deepEqual(
      matchMcpAppPageToolCall("executor", "executor.call", { calls: [read, first] }, reads),
      { matched: true, app: "property-base" },
    );
    for (const calls of [first, [first, second]]) {
      assert.deepEqual(matchMcpAppPageToolCall("executor", "executor.call", { calls }), {
        matched: true,
        app: "property-base",
      });
    }
    for (const calls of [
      [first, { path: "tools.other.edit" }],
      [first, {}],
      { path: "tools.executor.apps.install" },
    ]) {
      assert.deepEqual(matchMcpAppPageToolCall("executor", "executor.call", { calls }), {
        matched: true,
      });
    }
    assert.deepEqual(matchMcpAppPageToolCall("executor", "executor.execute"), { matched: true });
  });

  it("matches exact and hyphen-normalized server names and derives app slug", () => {
    assert.deepEqual(matchMcpAppPageToolCall("executor", "mcp__executor__linear.create_issue"), {
      matched: true,
      app: "linear",
    });
    assert.deepEqual(matchMcpAppPageToolCall("executor", "executor.call"), { matched: true });
    assert.deepEqual(matchMcpAppPageToolCall("executor", "executor.property-base.cases.create"), {
      matched: true,
      app: "property-base",
    });
    assert.deepEqual(matchMcpAppPageToolCall("executor", "mcp__executor__global_action"), {
      matched: true,
    });
    assert.deepEqual(matchMcpAppPageToolCall("my-exec", "mcp__my_exec__notes.update"), {
      matched: true,
      app: "notes",
    });
    assert.deepEqual(matchMcpAppPageToolCall("executor", "mcp__other__linear.create_issue"), {
      matched: false,
    });
    assert.deepEqual(matchMcpAppPageToolCall("", "mcp__executor__linear.create_issue"), {
      matched: false,
    });
  });
});

describe("McpAppEvents", () => {
  it.effect(
    "keeps an opted-in task subscribed without viewers and forwards only its signed app event",
    () =>
      Effect.gen(function* () {
        const pages = yield* makeFakeMcpAppPages();
        const settings = yield* makeFakeServerSettings();
        const sink = yield* makeFakeEventSink();
        const deliveries: string[] = [];
        const binding = {
          serverUrl: TEST_SERVER.url,
          app: "inbox",
          event: "item.changed",
          hookId: "test",
          token: "local",
        };
        const task = yield* appEventTask.pipe(
          Effect.provide(
            Layer.merge(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  T3CODE_MCP_APP_EVENT_TASK: JSON.stringify(binding),
                }),
              ),
              Layer.mock(ScheduledTaskService)({
                triggerWebhook: (request) => {
                  deliveries.push(request.bodyText);
                  return Effect.succeed({ _tag: "rate_limited", outcome: "queue_full" });
                },
              }),
            ),
          ),
        );
        let secret = "";
        const http = makeFakeHttpClient(({ body }) => {
          if (body.method === "events/subscribe") secret = body.params.delivery.secret;
          return { status: 200, body: { jsonrpc: "2.0", id: body.id, result: { id: "sub" } } };
        });
        let available = false;
        let configured = true;
        const events = yield* makeMcpAppEvents({
          task,
          resolvePublicBaseUrl: Effect.succeed("https://env.example.test"),
        }).pipe(
          Effect.provideService(McpAppPages, {
            ...pages.service,
            activeServer: Effect.sync(() =>
              configured ? { ...TEST_SERVER, hidden: new Set<string>() } : undefined,
            ),
            resolveActiveServer: Effect.sync(() => (available ? TEST_SERVER : undefined)),
          }),
          Effect.provideService(ServerSettingsService, settings.service),
          Effect.provideService(EventSink.EventSinkV2, sink.service),
          Effect.provideService(HttpClient.HttpClient, http),
        );
        yield* events.syncSubscription;
        assert.isEmpty(secret);
        available = true;
        yield* TestClock.adjust(Duration.seconds(15));
        assert.isNotEmpty(secret);
        const webhookTimestamp = String(Math.floor((yield* Clock.currentTimeMillis) / 1000));
        const send = (app: string, event: string, key = secret) => {
          const input = {
            webhookTimestamp,
            webhookId: "msg",
            rawBody: JSON.stringify({
              name: "executor.app_event",
              data: { app, event, data: { id: "record" } },
            }),
          };
          return events.handleWebhook({
            ...input,
            webhookSignature: signStandardWebhook({ ...input, secret: key }),
          });
        };
        assert.equal((yield* send(binding.app, binding.event, "wrong")).status, 401);
        assert.equal((yield* send("other", binding.event)).status, 200);
        assert.equal((yield* send(binding.app, "other")).status, 200);
        assert.isEmpty(deliveries);
        assert.equal((yield* send(binding.app, binding.event)).status, 503);
        assert.lengthOf(deliveries, 1);
        available = false;
        yield* events.syncSubscription;
        assert.equal((yield* send(binding.app, binding.event)).status, 503);
        configured = false;
        yield* events.syncSubscription;
        assert.equal((yield* send(binding.app, binding.event)).status, 401);
      }),
  );

  it.effect(
    "Layer 1 emits pagesChanged when an agent completes a configured MCP server tool call",
    () =>
      Effect.gen(function* () {
        const fakePages = yield* makeFakeMcpAppPages();
        const fakeSettings = yield* makeFakeServerSettings();
        const fakeSink = yield* makeFakeEventSink();
        const http = makeFakeHttpClient(() => ({ status: 404, body: {} }));

        yield* makeMcpAppEvents({ resolvePublicBaseUrl: Effect.succeed(null) }).pipe(
          Effect.provideService(McpAppPages, fakePages.service),
          Effect.provideService(ServerSettingsService, fakeSettings.service),
          Effect.provideService(EventSink.EventSinkV2, fakeSink.service),
          Effect.provideService(HttpClient.HttpClient, http),
        );
        yield* Effect.yieldNow;

        // Incomplete tool call should not notify.
        yield* fakeSink.publish({
          sequence: 1,
          commandId: null,
          event: {
            type: "turn-item.updated",
            payload: {
              id: "tool-1",
              type: "dynamic_tool",
              toolName: "mcp__executor__linear.create_issue",
              completedAt: null,
            },
          },
        });
        yield* Effect.yieldNow;
        assert.deepEqual(fakePages.notified, []);

        // Completed tool call notifies with app slug, and duplicate updates for same id are deduped.
        const completedEvent = {
          sequence: 2,
          commandId: null,
          event: {
            type: "turn-item.updated",
            payload: {
              id: "tool-1",
              type: "dynamic_tool",
              toolName: "mcp__executor__call",
              input: { calls: { path: "tools.linear.create_issue", input: {} } },
              completedAt: "2026-12-09T12:00:00Z",
            },
          },
        };
        yield* fakeSink.publish(completedEvent);
        yield* fakeSink.publish(completedEvent);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.deepEqual(fakePages.notified, [{ app: "linear" }]);

        // Tool call on another server is ignored.
        yield* fakeSink.publish({
          sequence: 3,
          commandId: null,
          event: {
            type: "turn-item.updated",
            payload: {
              id: "tool-2",
              type: "dynamic_tool",
              toolName: "mcp__other__linear.create_issue",
              completedAt: "2026-12-09T12:00:01Z",
            },
          },
        });
        yield* Effect.yieldNow;
        assert.deepEqual(fakePages.notified, [{ app: "linear" }]);
      }),
  );

  it.effect(
    "Layer 2 verifies Standard Webhooks challenge, rejects invalid HMAC, delivers executor.app_event, renews, and unsubscribes on scope close",
    () =>
      Effect.gen(function* () {
        const fakePages = yield* makeFakeMcpAppPages();
        const fakeSettings = yield* makeFakeServerSettings();
        const rpcCalls: Array<{
          readonly method: string;
          readonly params: any;
          readonly protocol: string | undefined;
        }> = [];
        let capturedSecret = "";

        const nowMs = yield* Clock.currentTimeMillis;
        const http = makeFakeHttpClient(({ headers, body }) => {
          rpcCalls.push({
            method: body.method,
            params: body.params,
            protocol: headers["mcp-protocol-version"],
          });
          if (body.method === "events/subscribe") {
            capturedSecret = body.params.delivery.secret;
            return {
              status: 200,
              body: {
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  id: "sub_123",
                  ...(rpcCalls.length === 1 ? { refreshBefore: nowMs + 3_600_000 } : {}),
                },
              },
            };
          }
          if (body.method === "events/unsubscribe") {
            return { status: 200, body: { jsonrpc: "2.0", id: body.id, result: {} } };
          }
          return { status: 404, body: {} };
        });

        const serviceScope = yield* Scope.make();
        const fakeSink = yield* makeFakeEventSink();
        const events: McpAppEvents["Service"] = yield* makeMcpAppEvents({
          resolvePublicBaseUrl: Effect.succeed("https://env.example.test"),
        }).pipe(
          Effect.provideService(McpAppPages, fakePages.service),
          Effect.provideService(ServerSettingsService, fakeSettings.service),
          Effect.provideService(EventSink.EventSinkV2, fakeSink.service),
          Effect.provideService(HttpClient.HttpClient, http),
          Scope.provide(serviceScope),
        );

        // No connected clients yet -> no subscribe call.
        yield* events.syncSubscription;
        assert.equal(rpcCalls.length, 0);

        // Connect a client -> triggers events/subscribe.
        yield* SubscriptionRef.set(fakePages.activeSubscribers, 1);
        yield* events.syncSubscription;
        assert.equal(rpcCalls.length, 1);
        assert.equal(rpcCalls[0]?.method, "events/subscribe");
        assert.equal(rpcCalls[0]?.protocol, "2026-07-28");
        assert.equal(rpcCalls[0]?.params.name, "executor.app_event");
        assert.equal(
          rpcCalls[0]?.params.delivery.url,
          "https://env.example.test/api/mcp-apps/events",
        );
        assert.isTrue(capturedSecret.startsWith("whsec_"));

        const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const ts = String(nowSeconds);

        // Challenge verification with valid HMAC returns 200 + challenge.
        const challengeBody = JSON.stringify({ type: "verification", challenge: "chal-xyz" });
        const challengeResult = yield* events.handleWebhook({
          rawBody: challengeBody,
          webhookId: "msg_1",
          webhookTimestamp: ts,
          webhookSignature: signStandardWebhook({
            secret: capturedSecret,
            webhookId: "msg_1",
            webhookTimestamp: ts,
            rawBody: challengeBody,
          }),
        });
        assert.deepEqual(challengeResult, { status: 200, body: { challenge: "chal-xyz" } });
        assert.deepEqual(fakePages.notified, []);

        // Invalid signature returns 401.
        const badSigResult = yield* events.handleWebhook({
          rawBody: challengeBody,
          webhookId: "msg_2",
          webhookTimestamp: ts,
          webhookSignature: "v1,invalid",
        });
        assert.equal(badSigResult.status, 401);

        // Stale timestamp (>5m) returns 401.
        const staleTs = String(nowSeconds - 600);
        const staleResult = yield* events.handleWebhook({
          rawBody: challengeBody,
          webhookId: "msg_3",
          webhookTimestamp: staleTs,
          webhookSignature: signStandardWebhook({
            secret: capturedSecret,
            webhookId: "msg_3",
            webhookTimestamp: staleTs,
            rawBody: challengeBody,
          }),
        });
        assert.equal(staleResult.status, 401);

        // Verified executor.app_event emits pagesChanged({ app }).
        const eventBody = JSON.stringify({
          type: "event",
          name: "executor.app_event",
          data: { app: "linear" },
        });
        const eventResult = yield* events.handleWebhook({
          rawBody: eventBody,
          webhookId: "msg_4",
          webhookTimestamp: ts,
          webhookSignature: signStandardWebhook({
            secret: capturedSecret,
            webhookId: "msg_4",
            webhookTimestamp: ts,
            rawBody: eventBody,
          }),
        });
        assert.deepEqual(eventResult, { status: 200, body: { ok: true } });
        assert.deepEqual(fakePages.notified, [{ app: "linear" }]);

        const firstSecret = capturedSecret;
        yield* TestClock.adjust(Duration.minutes(59));
        assert.isTrue(capturedSecret !== firstSecret);
        const secondSecret = capturedSecret;
        yield* TestClock.adjust(Duration.minutes(15));
        assert.isTrue(capturedSecret !== secondSecret);
        yield* Scope.close(serviceScope, Exit.void);
        assert.equal(rpcCalls.length, 6);
        for (const index of [0, 2, 4]) {
          assert.equal(rpcCalls[index]?.method, "events/subscribe");
          assert.equal(rpcCalls[index + 1]?.method, "events/unsubscribe");
          const params = rpcCalls[index + 1]?.params;
          assert.equal(params.name, "executor.app_event");
          assert.deepEqual(params.arguments, {});
          assert.deepEqual(params.delivery, {
            mode: "webhook",
            url: "https://env.example.test/api/mcp-apps/events",
          });
        }
      }),
  );

  describe("Layer 3: subscriptions/listen", () => {
    const sse = (messages: ReadonlyArray<unknown>, close = true, indent = 0) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const message of messages) {
            const data = JSON.stringify(message, null, indent).replaceAll("\n", "\ndata: ");
            controller.enqueue(new TextEncoder().encode(`event: message\ndata: ${data}\n\n`));
          }
          if (close) controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const ack = { jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: {} };
    const toolsChanged = { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} };

    const setup = (listen: (listenCall: number) => Response) =>
      Effect.gen(function* () {
        const fakePages = yield* makeFakeMcpAppPages();
        const fakeSettings = yield* makeFakeServerSettings();
        const listens: Array<{ headers: Record<string, string>; body: any }> = [];
        const http = makeFakeHttpClient(
          () => ({ status: 404, body: {} }),
          (request) => {
            listens.push(request);
            return listen(listens.length);
          },
        );
        const fakeSink = yield* makeFakeEventSink();
        const serviceScope = yield* Scope.make();
        const events = yield* makeMcpAppEvents({ resolvePublicBaseUrl: Effect.succeed(null) }).pipe(
          Effect.provideService(McpAppPages, fakePages.service),
          Effect.provideService(ServerSettingsService, fakeSettings.service),
          Effect.provideService(EventSink.EventSinkV2, fakeSink.service),
          Effect.provideService(HttpClient.HttpClient, http),
          Scope.provide(serviceScope),
        );
        /** The next `count` changes clients are told about. */
        const nextChanges = (count: number) =>
          PubSub.subscribe(fakePages.pubsub).pipe(
            Scope.provide(serviceScope),
            Effect.flatMap((subscription) =>
              Stream.fromSubscription(subscription).pipe(
                Stream.take(count),
                Stream.runCollect,
                Effect.forkChild,
              ),
            ),
          );
        return { fakePages, events, listens, serviceScope, nextChanges };
      });

    it.effect("turns the server's tools/list_changed into one catalog change per burst", () =>
      Effect.gen(function* () {
        const { fakePages, events, listens, serviceScope, nextChanges } = yield* setup(() =>
          sse([ack, toolsChanged, toolsChanged, toolsChanged], true, 2),
        );
        // Nobody is connected, so nothing listens.
        yield* events.syncSubscription;
        assert.equal(listens.length, 0);

        const changes = yield* nextChanges(1);
        yield* SubscriptionRef.set(fakePages.activeSubscribers, 1);
        yield* events.syncSubscription;
        yield* events.syncSubscription;
        assert.deepEqual(yield* Fiber.join(changes), [{ catalog: true }]);
        assert.deepEqual(fakePages.notified, [{ catalog: true }]);

        // One stream, however often sync runs.
        assert.equal(listens.length, 1);
        const call = listens[0]!;
        assert.equal(call.headers["mcp-method"], "subscriptions/listen");
        assert.equal(call.headers["mcp-protocol-version"], "2026-07-28");
        assert.equal(call.headers.authorization, "Bearer test-token");
        assert.deepEqual(call.body.params.notifications, { toolsListChanged: true });
        assert.equal(
          call.body.params._meta["io.modelcontextprotocol/protocolVersion"],
          "2026-07-28",
        );
        assert.deepEqual(call.body.params._meta["io.modelcontextprotocol/clientCapabilities"], {});

        yield* Scope.close(serviceScope, Exit.void);
      }),
    );

    it.effect("reconnects a closed stream, then re-lists for what the gap missed", () =>
      Effect.gen(function* () {
        const { fakePages, events, listens, serviceScope, nextChanges } = yield* setup((call) =>
          call === 1 ? sse([ack, toolsChanged]) : sse([ack], false),
        );
        const first = yield* nextChanges(1);
        yield* SubscriptionRef.set(fakePages.activeSubscribers, 1);
        yield* events.syncSubscription;
        yield* Fiber.join(first);
        assert.equal(listens.length, 1);

        const reconnected = yield* nextChanges(1);
        yield* TestClock.adjust(Duration.seconds(15));
        assert.deepEqual(yield* Fiber.join(reconnected), [{ catalog: true }]);
        assert.equal(listens.length, 2);

        // The last client leaving ends the stream for good.
        yield* SubscriptionRef.set(fakePages.activeSubscribers, 0);
        yield* events.syncSubscription;
        yield* TestClock.adjust(Duration.seconds(60));
        assert.equal(listens.length, 2);
        yield* Scope.close(serviceScope, Exit.void);
      }),
    );

    it.effect("asks a server that cannot push once, and not again", () =>
      Effect.gen(function* () {
        const requested = Promise.withResolvers<void>();
        const { fakePages, events, listens, serviceScope } = yield* setup(() => {
          requested.resolve();
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32601, message: "Method not found" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        });
        yield* SubscriptionRef.set(fakePages.activeSubscribers, 1);
        yield* events.syncSubscription;
        yield* Effect.promise(() => requested.promise);
        yield* events.syncSubscription;
        yield* TestClock.adjust(Duration.minutes(5));
        assert.equal(listens.length, 1);
        assert.deepEqual(fakePages.notified, []);
        yield* Scope.close(serviceScope, Exit.void);
      }),
    );
  });

  it.effect("Layer 2 degrades silently when MCP server does not support events/subscribe", () =>
    Effect.gen(function* () {
      const fakePages = yield* makeFakeMcpAppPages();
      const fakeSettings = yield* makeFakeServerSettings();
      let calls = 0;

      const http = makeFakeHttpClient(({ body }) => {
        calls += 1;
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32601, message: "Method not found" },
          },
        };
      });

      const fakeSink = yield* makeFakeEventSink();
      const events = yield* makeMcpAppEvents({
        resolvePublicBaseUrl: Effect.succeed("https://env.example.test"),
      }).pipe(
        Effect.provideService(McpAppPages, fakePages.service),
        Effect.provideService(ServerSettingsService, fakeSettings.service),
        Effect.provideService(EventSink.EventSinkV2, fakeSink.service),
        Effect.provideService(HttpClient.HttpClient, http),
      );

      yield* SubscriptionRef.set(fakePages.activeSubscribers, 1);
      yield* events.syncSubscription;
      yield* events.syncSubscription;
      // Only attempted once; marked unsupported for this server fingerprint.
      assert.equal(calls, 1);
    }),
  );

  it.effect(
    "Layer 2 consumes an open SSE subscribe reply without waiting for EOF and times out stalled bodies",
    () =>
      Effect.gen(function* () {
        const fakePages = yield* makeFakeMcpAppPages();
        const fakeSettings = yield* makeFakeServerSettings();
        let attempt = 0;
        let capturedSecret = "";

        const http = HttpClient.make((request) =>
          Effect.sync(() => {
            attempt += 1;
            const rawBody =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            const parsedBody = rawBody.length > 0 ? JSON.parse(rawBody) : {};
            if (parsedBody.method === "subscriptions/listen") {
              attempt -= 1;
              return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
            }

            if (attempt === 1) {
              // Stalled body after headers: never emits data or closes.
              const stalledStream = new ReadableStream<Uint8Array>({
                start() {},
              });
              return HttpClientResponse.fromWeb(
                request,
                new Response(stalledStream, {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }

            capturedSecret = parsedBody.params?.delivery?.secret ?? "";
            // Open SSE stream: emits JSON-RPC reply then stays open indefinitely.
            const sseStream = new ReadableStream<Uint8Array>({
              start(controller) {
                const payload = JSON.stringify({
                  jsonrpc: "2.0",
                  id: parsedBody.id,
                  result: { subscriptionId: "sub_sse" },
                });
                controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
              },
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(sseStream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
            );
          }),
        );

        const fakeSink = yield* makeFakeEventSink();
        const events = yield* makeMcpAppEvents({
          resolvePublicBaseUrl: Effect.succeed("https://env.example.test"),
        }).pipe(
          Effect.provideService(McpAppPages, fakePages.service),
          Effect.provideService(ServerSettingsService, fakeSettings.service),
          Effect.provideService(EventSink.EventSinkV2, fakeSink.service),
          Effect.provideService(HttpClient.HttpClient, http),
        );

        // First sync hits stalled body -> times out after 15s and releases syncLock cleanly.
        yield* SubscriptionRef.set(fakePages.activeSubscribers, 1);
        const stalledFiber = yield* Effect.forkChild(events.syncSubscription);
        yield* TestClock.adjust(Duration.seconds(15));
        yield* Fiber.join(stalledFiber);
        assert.isAtLeast(attempt, 1);

        // Ensure an SSE subscribe completes immediately without waiting for EOF and activates the subscription.
        const attemptsBeforeSse = attempt;
        if (capturedSecret === "") {
          yield* events.syncSubscription;
          assert.equal(attempt, attemptsBeforeSse + 1);
        }
        assert.isTrue(capturedSecret.startsWith("whsec_"));

        const ts = String(Math.floor((yield* Clock.currentTimeMillis) / 1000));
        const eventBody = JSON.stringify({
          type: "event",
          name: "executor.app_event",
          data: { app: "crm" },
        });
        const result = yield* events.handleWebhook({
          rawBody: eventBody,
          webhookId: "msg_sse_1",
          webhookTimestamp: ts,
          webhookSignature: signStandardWebhook({
            secret: capturedSecret,
            webhookId: "msg_sse_1",
            webhookTimestamp: ts,
            rawBody: eventBody,
          }),
        });
        assert.deepEqual(result, { status: 200, body: { ok: true } });
        assert.deepEqual(fakePages.notified, [{ app: "crm" }]);
      }),
  );
});
