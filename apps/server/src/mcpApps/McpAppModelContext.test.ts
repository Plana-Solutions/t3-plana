import {
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  TurnItemId,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const layer = it.layer(
  Layer.merge(database, McpAppModelContext.layer.pipe(Layer.provide(database))),
);

const threadId = ThreadId.make("thread-context");
const forkId = ThreadId.make("thread-context-fork");

const insertAppItem = (itemId: string, runId: string, runStatus: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, ${runId.length}, 'codex', ${runStatus}, '2026-01-01', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${itemId}, ${threadId}, ${runId}, 0, 'dynamic_tool', 'completed', '2026-01-01', '{}')
    `;
  });

layer("McpAppModelContext", (it) => {
  it.effect("identifies one linked Executor project without guessing between links", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* McpAppModelContext.McpAppModelContext;
      const link: ThreadIssueLink = {
        tracker: IssueTrackerKind.make("executor"),
        host: "executor",
        scope: "customer-app/general",
        projectId: ProjectId.make("project"),
        key: "7",
        displayKey: "#7",
        title: "Old title",
        url: "https://example.test/7",
        source: "manual",
        linkedAt: "2026-01-01T00:00:00.000Z",
      };
      const [note] = yield* McpAppModelContext.forProvider(store, threadId, [link]);
      assert.equal(note?.key, "current_executor_project");
      assert.deepEqual(JSON.parse(note?.text ?? "null"), {
        app: "customer-app",
        desk: "general",
        key: "7",
      });
      assert.deepEqual(
        yield* McpAppModelContext.forProvider(store, threadId, [link, { ...link, key: "8" }]),
        [],
      );
      assert.deepEqual(yield* McpAppModelContext.forProvider(store, threadId, []), []);
    }),
  );

  it.effect("sends only apps still in the thread's history, including a fork's", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* McpAppModelContext.McpAppModelContext;
      yield* insertAppItem("item-kept", "run-a", "completed");
      yield* insertAppItem("item-rolled-back", "run-bb", "rolled_back");
      const set = (thread: ThreadId, itemId: string, text: string) =>
        store.set({
          threadId: thread,
          itemId: TurnItemId.make(itemId),
          server: "todos",
          tool: "list_todos",
          text,
        });
      yield* set(threadId, "item-kept", "kept");
      yield* set(threadId, "item-rolled-back", "from a rolled-back run");
      yield* set(threadId, "item-deleted", "from an item that is gone");

      yield* set(forkId, "item-kept", "from the fork");
      yield* set(forkId, "item-rolled-back", "inherited before the rollback");

      const texts = (thread: ThreadId) =>
        store.forThread(thread).pipe(Effect.map((entries) => entries.map((entry) => entry.text)));
      assert.deepEqual(yield* texts(threadId), ["kept"]);
      assert.deepEqual(yield* texts(forkId), ["from the fork", "inherited before the rollback"]);

      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES
          ('original', ${forkId}, 1, 'codex', 'completed', '2026-01-01', '{}'),
          ('restart', ${forkId}, 2, 'codex', 'completed', '2026-01-01',
            '{"freshContext":true,"userMessageId":"scheduled","restartContinuationOfRunId":"original"}')
      `;
      assert.deepEqual(yield* texts(forkId), []);

      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('unassigned', ${forkId}, NULL, 0, 'user_message', 'completed', '2026-01-01',
            '{"messageId":"scheduled"}'),
          ('original-prompt', ${forkId}, 'original', 1, 'user_message', 'completed', '2026-01-01',
            '{"messageId":"scheduled","scheduledTaskId":"task"}')
      `;
      assert.deepEqual(yield* texts(forkId), ["from the fork", "inherited before the rollback"]);

      // An ordinary first prompt makes this a /clear even if a later prompt is scheduled.
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('later', ${forkId}, 'restart', 3, 'user_message', 'completed', '2026-01-01',
            '{"messageId":"later","scheduledTaskId":"task"}'),
          ('clear', ${forkId}, 'restart', 2, 'user_message', 'completed', '2026-01-01',
            '{"messageId":"clear"}'),
          ('current', ${forkId}, 'restart', 4, 'dynamic_tool', 'completed', '2026-01-01', '{}')
      `;
      yield* set(forkId, "current", "after clear");
      assert.deepEqual(yield* texts(forkId), ["after clear"]);
      assert.deepEqual(yield* texts(threadId), ["kept"]);

      yield* set(threadId, "item-kept", "");
      assert.deepEqual(yield* texts(threadId), []);
    }),
  );
});
