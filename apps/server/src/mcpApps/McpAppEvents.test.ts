import type { McpAppPagesChangedEvent, OrchestrationV2StoredEvent } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { signStandardWebhook } from "@t3tools/shared/planaWebhook";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeMcpAppEvents, matchMcpAppPageToolCall } from "./McpAppEvents.ts";
import { McpAppPages, type McpAppPagesResolvedServer } from "./McpAppPages.ts";

const TEST_SERVER: McpAppPagesResolvedServer = {
  name: "executor",
  fingerprint: "fp-executor-1",
  url: "https://executor.example.test/mcp",
  headers: { authorization: "Bearer test-token" },
};

interface Rpc {
  headers: Readonly<Record<string, string>>;
  body: {
    id: number;
    method: string;
    params: {
      name?: string;
      arguments?: unknown;
      delivery?: { mode: string; secret?: string; url: string };
      notifications?: unknown;
      _meta: Record<string, unknown>;
    };
  };
}

const unsupported = () => Response.json({}, { status: 404 });
const makeFakeHttpClient = (
  handle: (rpc: Rpc) => Response = unsupported,
  listen: (rpc: Rpc) => Response = unsupported,
) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== "Uint8Array") throw new Error("Expected a JSON body");
      const body: Rpc["body"] = JSON.parse(new TextDecoder().decode(request.body.body));
      const reply = body.method === "subscriptions/listen" ? listen : handle;
      return HttpClientResponse.fromWeb(request, reply({ headers: request.headers, body }));
    }),
  );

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

const makeEvents = (
  http: HttpClient.HttpClient,
  publicBaseUrl: string | null = null,
  stream: Stream.Stream<OrchestrationV2StoredEvent> = Stream.empty,
) =>
  Effect.gen(function* () {
    const activeSubscribers = yield* SubscriptionRef.make(0);
    const changes = yield* Queue.unbounded<McpAppPagesChangedEvent>();
    const notify = (event: McpAppPagesChangedEvent) =>
      Queue.offer(changes, event).pipe(Effect.asVoid);
    const events = yield* makeMcpAppEvents({
      resolvePublicBaseUrl: Effect.succeed(publicBaseUrl),
    }).pipe(
      Effect.provide([
        Layer.mock(McpAppPages, {
          watchCatalog: () => Effect.succeed(Effect.never),
          invalidateCatalog: Effect.void,
          knownReads: () => Effect.succeed(new Set<string>()),
          notifyCatalogChanged: notify({ catalog: true }),
          notifyChanged: (app) => notify(app ? { app } : {}),
          activeSubscriberCount: SubscriptionRef.get(activeSubscribers),
          activeSubscriberChanges: SubscriptionRef.changes(activeSubscribers),
          resolveActiveServer: Effect.succeed(TEST_SERVER),
        }),
        ServerSettingsService.layerTest({ mcpAppPages: { server: "executor", hidden: [] } }),
        Layer.mock(EventSink.EventSinkV2, {
          latestSequence: () => Effect.succeed(0),
          stream: () => stream,
        }),
        Layer.succeed(HttpClient.HttpClient, http),
      ]),
    );
    return { events, changes, activeSubscribers };
  });

const deliver = Effect.fn(function* (
  events: Effect.Success<ReturnType<typeof makeMcpAppEvents>>,
  secret: string,
  message: object,
  ageSeconds = 0,
) {
  const input = {
    rawBody: JSON.stringify(message),
    webhookId: "msg_1",
    webhookTimestamp: String(Math.floor((yield* Clock.currentTimeMillis) / 1000) - ageSeconds),
  };
  return yield* events.handleWebhook({
    ...input,
    webhookSignature: yield* signStandardWebhook({ ...input, secret }),
  });
});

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
    "Layer 1 emits pagesChanged when an agent completes a configured MCP server tool call",
    () =>
      Effect.gen(function* () {
        const completed = {
          id: "tool-1",
          type: "dynamic_tool",
          toolName: "mcp__executor__call",
          input: { calls: { path: "tools.linear.create_issue", input: {} } },
          completedAt: "2026-12-09T12:00:00Z",
        };
        const drained = yield* Deferred.make<void>();
        const stream = Stream.fromIterable(
          [
            { ...completed, id: "incomplete", completedAt: null },
            completed,
            completed,
            { ...completed, id: "other", toolName: "mcp__other__linear.create_issue" },
          ].map(
            (payload, index) =>
              ({
                sequence: index + 1,
                commandId: null,
                event: { type: "turn-item.updated", payload },
              }) as OrchestrationV2StoredEvent,
          ),
        ).pipe(Stream.ensuring(Deferred.succeed(drained, undefined)));
        const { changes } = yield* makeEvents(makeFakeHttpClient(), null, stream);
        yield* Deferred.await(drained);
        assert.equal(yield* Queue.size(changes), 1);
        assert.deepEqual(yield* Queue.takeAll(changes), [{ app: "linear" }]);
      }),
  );

  it.effect(
    "Layer 2 verifies Standard Webhooks challenge, rejects invalid HMAC, delivers executor.app_event, renews, and unsubscribes on scope close",
    () =>
      Effect.gen(function* () {
        const rpcCalls: Rpc["body"][] = [];
        let capturedSecret = "";

        const nowMs = yield* Clock.currentTimeMillis;
        const http = makeFakeHttpClient(({ headers, body }) => {
          rpcCalls.push(body);
          assert.equal(headers["mcp-protocol-version"], "2026-07-28");
          if (body.method === "events/subscribe")
            capturedSecret = body.params.delivery?.secret ?? "";
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result:
              body.method === "events/subscribe"
                ? {
                    id: "sub_123",
                    ...(rpcCalls.length === 1 ? { refreshBefore: nowMs + 3_600_000 } : {}),
                  }
                : {},
          });
        });

        const serviceScope = yield* Scope.make();
        const { activeSubscribers, changes, events } = yield* makeEvents(
          http,
          "https://env.example.test",
        ).pipe(Scope.provide(serviceScope));

        // No connected clients yet -> no subscribe call.
        yield* events.syncSubscription;
        assert.equal(rpcCalls.length, 0);

        // Connect a client -> triggers events/subscribe.
        yield* SubscriptionRef.set(activeSubscribers, 1);
        yield* events.syncSubscription;
        assert.equal(rpcCalls.length, 1);
        assert.equal(rpcCalls[0]?.method, "events/subscribe");
        assert.equal(rpcCalls[0]?.params.name, "executor.app_event");
        assert.equal(
          rpcCalls[0]?.params.delivery?.url,
          "https://env.example.test/api/mcp-apps/events",
        );
        assert.isTrue(capturedSecret.startsWith("whsec_"));

        const challenge = { type: "verification", challenge: "chal-xyz" };
        assert.deepEqual(yield* deliver(events, capturedSecret, challenge), {
          status: 200,
          body: { challenge: "chal-xyz" },
        });
        assert.equal((yield* deliver(events, "whsec_d3Jvbmc=", challenge)).status, 401);
        assert.equal((yield* deliver(events, capturedSecret, challenge, 600)).status, 401);
        assert.equal(yield* Queue.size(changes), 0);
        const event = { type: "event", name: "executor.app_event", data: { app: "linear" } };
        assert.deepEqual(yield* deliver(events, capturedSecret, event), {
          status: 200,
          body: { ok: true },
        });
        assert.deepEqual(yield* Queue.takeAll(changes), [{ app: "linear" }]);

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
          assert.equal(params?.name, "executor.app_event");
          assert.deepEqual(params?.arguments, {});
          assert.deepEqual(params?.delivery, {
            mode: "webhook",
            url: "https://env.example.test/api/mcp-apps/events",
          });
        }
      }),
  );

  describe("Layer 3: subscriptions/listen", () => {
    const ack = { jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: {} };
    const toolsChanged = { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} };

    const setup = (listen: (listenCall: number) => Response) =>
      Effect.gen(function* () {
        const listens: Rpc[] = [];
        const http = makeFakeHttpClient(unsupported, (request) => {
          listens.push(request);
          return listen(listens.length);
        });
        return { ...(yield* makeEvents(http)), listens };
      });

    it.effect("turns the server's tools/list_changed into one catalog change per burst", () =>
      Effect.gen(function* () {
        const { activeSubscribers, changes, events, listens } = yield* setup(() =>
          sse([ack, toolsChanged, toolsChanged, toolsChanged], true, 2),
        );
        // Nobody is connected, so nothing listens.
        yield* events.syncSubscription;
        assert.equal(listens.length, 0);

        yield* SubscriptionRef.set(activeSubscribers, 1);
        yield* events.syncSubscription;
        yield* events.syncSubscription;
        assert.deepEqual(yield* Queue.takeAll(changes), [{ catalog: true }]);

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
      }),
    );

    it.effect("reconnects a closed stream, then re-lists for what the gap missed", () =>
      Effect.gen(function* () {
        const { activeSubscribers, changes, events, listens } = yield* setup((call) =>
          call === 1 ? sse([ack, toolsChanged]) : sse([ack], false),
        );
        yield* SubscriptionRef.set(activeSubscribers, 1);
        yield* events.syncSubscription;
        assert.deepEqual(yield* Queue.take(changes), { catalog: true });
        assert.equal(listens.length, 1);

        yield* TestClock.adjust(Duration.seconds(15));
        assert.deepEqual(yield* Queue.takeAll(changes), [{ catalog: true }]);
        assert.equal(listens.length, 2);

        // The last client leaving ends the stream for good.
        yield* SubscriptionRef.set(activeSubscribers, 0);
        yield* events.syncSubscription;
        yield* TestClock.adjust(Duration.seconds(60));
        assert.equal(listens.length, 2);
      }),
    );

    it.effect("asks a server that cannot push once, and not again", () =>
      Effect.gen(function* () {
        const requested = Promise.withResolvers<void>();
        const { activeSubscribers, changes, events, listens } = yield* setup(() => {
          requested.resolve();
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32601, message: "Method not found" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        });
        yield* SubscriptionRef.set(activeSubscribers, 1);
        yield* events.syncSubscription;
        yield* Effect.promise(() => requested.promise);
        yield* events.syncSubscription;
        yield* TestClock.adjust(Duration.minutes(5));
        assert.equal(listens.length, 1);
        assert.equal(yield* Queue.size(changes), 0);
      }),
    );
  });

  it.effect("Layer 2 degrades silently when MCP server does not support events/subscribe", () =>
    Effect.gen(function* () {
      let calls = 0;

      const http = makeFakeHttpClient(({ body }) => {
        calls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "Method not found" },
        });
      });
      const { activeSubscribers, events } = yield* makeEvents(http, "https://env.example.test");

      yield* SubscriptionRef.set(activeSubscribers, 1);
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
        let attempt = 0;
        let capturedSecret = "";

        const http = makeFakeHttpClient(({ body }) => {
          if (++attempt === 1)
            return new Response(new ReadableStream(), {
              headers: { "content-type": "application/json" },
            });
          capturedSecret = body.params.delivery?.secret ?? "";
          return sse(
            [{ jsonrpc: "2.0", id: body.id, result: { subscriptionId: "sub_sse" } }],
            false,
          );
        });

        const { activeSubscribers, changes, events } = yield* makeEvents(
          http,
          "https://env.example.test",
        );

        // First sync hits stalled body -> times out after 15s and releases syncLock cleanly.
        yield* SubscriptionRef.set(activeSubscribers, 1);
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

        const result = yield* deliver(events, capturedSecret, {
          type: "event",
          name: "executor.app_event",
          data: { app: "crm" },
        });
        assert.deepEqual(result, { status: 200, body: { ok: true } });
        assert.deepEqual(yield* Queue.takeAll(changes), [{ app: "crm" }]);
      }),
  );
});
