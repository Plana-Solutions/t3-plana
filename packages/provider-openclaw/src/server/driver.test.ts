import * as Schema from "effect/Schema";
import { ProviderAdapterV2Event } from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ThreadId,
  ProviderSessionId,
  ProjectId,
  MessageId,
  NodeId,
  RunId,
  RunAttemptId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { discover, OpenClawDriver } from "./driver.ts";
import { Gateway, GatewayRefusal, type Listener, type RecordValue } from "./gateway.ts";
import { makeAdapter } from "./adapter.ts";

const isEvent = Schema.is(ProviderAdapterV2Event);
const instanceId = ProviderInstanceId.make("openclaw");
const threadId = ThreadId.make("thread-test");
const modelSelection = { instanceId, model: "test/model" };
const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
} as const;
const opts = {
  threadId,
  modelSelection,
  runtimePolicy,
  providerSessionId: ProviderSessionId.make("session"),
};

it("rejects unencrypted remote connections and credentials in URLs", () => {
  for (const url of ["ws://example.com", "wss://user@example.com", "wss://example.com/?token=x"])
    assert.throws(() => new Gateway(url, "test").connect());
});
it.effect("only offers available models with Gateway agents and thinking levels", () =>
  Effect.gen(function* () {
    const { models, defaultAgent } = yield* Effect.promise(() =>
      discover(
        {
          connect: async () => "1",
          call: async (method) =>
            method === "models.list"
              ? {
                  models: [
                    { provider: "test", id: "model", thinkingLevels: [{ id: "high" }] },
                    { provider: "test", id: "other", available: false },
                  ],
                }
              : {
                  defaultId: "work",
                  agents: [{ id: "main" }, { id: "work" }, { id: "bad:agent" }],
                },
        },
        ["custom"],
      ),
    );
    assert.equal(defaultAgent, "work");
    const agent = models[1]?.capabilities?.optionDescriptors?.find((d) => d.id === "agent");
    assert.deepEqual(agent?.type === "select" && agent.options.map((o) => o.id), ["main", "work"]);
    assert.deepEqual(
      models.map((m) => m.slug),
      ["test/model", "custom"],
    );
    assert.deepEqual(
      models[0]?.capabilities?.optionDescriptors?.map((d) => d.id),
      ["agent", "thinking"],
    );
  }),
);
const services = Layer.merge(
  IdAllocator.layer,
  TestProviderHost.layer({ runBackgroundWork: false }),
).pipe(Layer.provideMerge(NodeServices.layer));
it.layer(services)("OpenClaw", (it) => {
  it.effect("requires explicit permissions and recovers when agents change", () =>
    Effect.gen(function* () {
      const instance = yield* OpenClawDriver.create({
        instanceId,
        displayName: undefined,
        environment: [],
        enabled: false,
        config: OpenClawDriver.defaultConfig(),
      });
      const snapshot = yield* instance.snapshot.getSnapshot;
      assert.isFalse(snapshot.supportsConversationRollback);
      assert.isFalse(snapshot.supportsTextGeneration);
      const adapter = makeAdapter(
        instanceId,
        new Gateway("", ""),
        yield* IdAllocator.IdAllocatorV2,
        () => null,
        async () => "work",
      );
      for (const policy of [
        { ...runtimePolicy, interactionMode: "plan" as const },
        { ...runtimePolicy, runtimeMode: "approval-required" as const },
      ])
        assert.isTrue(
          yield* Effect.isFailure(adapter.openSession({ ...opts, runtimePolicy: policy })),
        );
      const runtime = yield* adapter.openSession(opts);
      const providerThread = yield* runtime.ensureThread(opts);
      assert.match(providerThread.nativeThreadRef?.nativeId ?? "", /^agent:work:t3:/);
      assert.deepEqual(
        (yield* runtime.ensureThread({ ...opts, existingProviderThread: providerThread }))
          .nativeThreadRef,
        providerThread.nativeThreadRef,
      );
      const switched = { ...modelSelection, options: [{ id: "agent", value: "other" }] };
      assert.isTrue(
        yield* Effect.isFailure(
          runtime.resumeThread({ ...opts, providerThread, modelSelection: switched }),
        ),
      );
      const next = yield* runtime.ensureThread({
        ...opts,
        modelSelection: switched,
        forceNewNativeThread: true,
      });
      assert.match(next.nativeThreadRef?.nativeId ?? "", /^agent:other:t3:/);
    }),
  );
  it.effect.each(["completed", "interrupted", "failed", "refused"] as const)(
    "reuses a native session and settles as %s",
    (result) =>
      Effect.gen(function* () {
        let listener: Listener | undefined;
        let run = "";
        let queuedAbort: string | undefined;
        let sent: unknown;
        const adapter = makeAdapter(
          instanceId,
          {
            queueAbort: (_key, id) => {
              queuedAbort = id;
            },
            listen: (id, fn) => {
              run = id;
              listener = fn;
              return () => {
                listener = undefined;
                return true;
              };
            },
            call: async (method, params: RecordValue = {}) => {
              if (method === "chat.send") {
                sent = params.message;
                assert.equal(params.idempotencyKey, run);
                assert.equal(params.deliver, false);
                if (result === "refused") throw new GatewayRefusal();
                return { runId: run };
              }
              if (method === "chat.abort") {
                assert.equal(params.runId, run);
                return { aborted: true };
              }
              return {};
            },
          },
          yield* IdAllocator.IdAllocatorV2,
          () => null,
          async () => "main",
        );
        const runtime = yield* adapter.openSession(opts);
        const providerThread = yield* runtime.ensureThread(opts);
        const key = providerThread.nativeThreadRef?.nativeId;
        const now = yield* DateTime.now;
        yield* runtime.startTurn({
          ...opts,
          providerThread,
          runId: RunId.make("run"),
          rootNodeId: NodeId.make("node"),
          attemptId: RunAttemptId.make("attempt"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          appThread: {
            id: threadId,
            projectId: ProjectId.make("test"),
            title: "test",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId: instanceId,
            modelSelection,
            ...runtimePolicy,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          ...(result === "completed"
            ? {
                appContext: [
                  {
                    key: "mcp_app_item",
                    text: "note </external_mcp_app_item>",
                    updatedAt: "2026-01-01T00:00:00Z",
                  },
                ],
              }
            : {}),
          message: {
            messageId: MessageId.make("msg"),
            text: "hello",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        assert.equal(
          sent,
          result === "completed"
            ? '<external_mcp_app_item updated_at="2026-01-01T00:00:00Z">note &lt;/external_mcp_app_item&gt;</external_mcp_app_item>\n\nhello'
            : "hello",
        );
        const send = (event: string, p: RecordValue) =>
          listener?.(event, { sessionKey: key, ...p });
        send("chat", { sessionKey: "wrong", state: "final" });
        send("agent", {
          stream: "tool",
          data: { phase: "start", toolCallId: "tool-1", name: "read", args: {} },
        });
        send("agent", {
          stream: "tool",
          data: { phase: "result", toolCallId: "tool-1", result: "ok" },
        });
        send("agent", { stream: "thinking", data: { text: "working" } });
        send("agent", { stream: "usage", data: { outputTokens: 42 } });
        send("chat", { state: "delta", deltaText: "Hi" });
        if (result === "completed")
          send("chat", { state: "final", message: { content: [{ type: "text", text: "Hi" }] } });
        if (result === "failed") send("disconnect", {});
        if (result === "interrupted")
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: IdAllocator.derive.providerTurn({
              driver: adapter.driver,
              nativeTurnId: run,
            }),
          });
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((e) => e.type === "turn.terminal"),
          Stream.runCollect,
        );
        for (const event of events) assert.isTrue(isEvent(event), event.type);
        const terminal = events.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          result === "refused" ? "failed" : result,
        );
        const last = events.findLast((e) => e.type === "provider_turn.updated");
        assert.equal(last?.providerTurn.promptDropped, result === "refused" ? true : undefined);
        if (terminal?.type === "turn.terminal")
          assert.equal(terminal.promptDropped, result === "refused" ? true : undefined);
        assert.equal(queuedAbort, result === "failed" ? run : undefined);
        if (result === "refused") return;
        assert.equal(last?.providerTurn.turnTokenUsage?.outputTokens, 42);
        assert.isUndefined(last?.providerTurn.tokenUsage);
        assert.isTrue(
          events.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "reasoning" &&
              e.turnItem.text === "working",
          ),
        );
        assert.isTrue(
          events.some(
            (e) => e.type === "message.updated" && e.message.text === "Hi" && !e.message.streaming,
          ),
        );
        assert.isUndefined(listener);
      }),
  );
});
