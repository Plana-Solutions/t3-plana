import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ServerSelfUpdateError,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SandboxUpdates from "./SandboxUpdates.ts";

const threadId = ThreadId.make("thread:sandbox-updates");
const providerInstanceId = ProviderInstanceId.make("codex");

it.effect("serializes sandbox updates with run admission and preserves pending approvals", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const run: OrchestrationV2DomainEvent = {
      id: EventId.make("sandbox-updates:run"),
      threadId,
      occurredAt: now,
      type: "run.created",
      payload: {
        id: RunId.make("run:sandbox-updates"),
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-6" },
        providerThreadId: ProviderThreadId.make("provider-thread:sandbox-updates"),
        userMessageId: MessageId.make("message:sandbox-updates"),
        rootNodeId: NodeId.make("node:sandbox-updates"),
        activeAttemptId: RunAttemptId.make("attempt:sandbox-updates"),
        status: "waiting",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    };
    const start = sink.write({ events: [run] });
    yield* SandboxUpdates.check((reserve) =>
      Effect.gen(function* () {
        yield* reserve;
        assert.equal((yield* Effect.result(start))._tag, "Failure");
        return yield* new ServerSelfUpdateError({ reason: "Launcher rejected the update." });
      }),
    );
    yield* SandboxUpdates.check((reserve) =>
      Effect.gen(function* () {
        assert.equal((yield* start.pipe(Effect.orDie)).length, 1);
        yield* reserve;
        return yield* Effect.die("Reserved while awaiting approval");
      }),
    );
    yield* SandboxUpdates.check(() => Effect.die("Started staging while awaiting approval"));
  }).pipe(
    Effect.provide(
      EventSink.layer.pipe(
        Layer.provide(
          Layer.merge(
            EventStore.layer,
            ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          ),
        ),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
    Effect.provideService(EventStore.RunAdmission, { closed: false }),
  ),
);
