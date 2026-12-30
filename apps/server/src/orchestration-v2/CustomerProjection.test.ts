import { customerShell } from "@t3tools/shared/customerShell";
import { assert, it } from "@effect/vitest";
import {
  OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  customerEvent,
  customerHistory,
  customerItem,
  customerReadOnly,
  customerStreamItem,
  customerThread,
} from "@t3tools/shared/customerProjection";
import { projectTurnItemForDetail, projectTurnItemForWire } from "./WireProjection.ts";

const now = DateTime.makeUnsafe("2026-12-13T10:00:00Z");
const encodeItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2TurnItem));
const encodeEvent = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2DomainEvent));

let ordinal = 0;
const item = (fields: Record<string, unknown>): OrchestrationV2TurnItem =>
  ({
    id: `item:${++ordinal}`,
    threadId: "thread:1",
    runId: "run:1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: { driver: "codex", nativeId: "native-1", strength: "strong" },
    parentItemId: null,
    ordinal,
    status: "completed",
    title: "PRIVATE_title",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    ...fields,
  }) as OrchestrationV2TurnItem;

const image = { type: "image", mimeType: "image/png", data: "SHOWN_imagebytes" };
const app = {
  attachmentId: "att-1",
  server: "leases",
  tool: "review",
  resourceUri: "ui://leases/review",
};

const items = [
  item({
    type: "user_message",
    messageId: "m1",
    createdBy: "user",
    creationSource: "web",
    inputIntent: "turn_start",
    text: "SHOWN_question",
    attachments: [],
    title: null,
  }),
  item({
    type: "user_message",
    messageId: "m2",
    createdBy: "agent",
    creationSource: "mcp",
    inputIntent: "turn_start",
    text: "PRIVATE_delegated_prompt",
    attachments: [],
  }),
  item({
    type: "assistant_message",
    messageId: "m3",
    text: "SHOWN_answer",
    streaming: false,
    title: null,
  }),
  item({ type: "reasoning", text: "**PRIVATE_heading**\nPRIVATE_thought", streaming: true }),
  item({
    type: "command_execution",
    input: "cat PRIVATE_path/.env",
    output: "API_KEY=PRIVATE_key\n",
    exitCode: 1,
    toolSource: { key: "k", name: "PRIVATE_source", kind: "integration" },
  }),
  item({
    type: "file_change",
    fileName: "/home/PRIVATE_dir/SHOWN_report.xlsx",
    diffStr: "+PRIVATE_diff",
    changes: [{ operation: "update", path: "PRIVATE_change" }],
  }),
  item({ type: "file_search", pattern: "PRIVATE_grep", results: [{ fileName: "PRIVATE_hit" }] }),
  item({ type: "web_search", patterns: ["PRIVATE_query"], results: [{ title: "PRIVATE_page" }] }),
  item({
    type: "dynamic_tool",
    toolName: "PRIVATE_tool",
    input: { token: "PRIVATE_token" },
    output: { content: [{ type: "text", text: "PRIVATE_trace" }] },
  }),
  item({
    type: "dynamic_tool",
    toolName: "leases.review",
    title: "Review leases",
    input: { property: "SHOWN_property" },
    output: { [MCP_APP_OUTPUT_KEY]: app, result: { structuredContent: { rent: "SHOWN_rent" } } },
  }),
  item({
    type: "dynamic_tool",
    toolName: "mcp__t3-code__html_render",
    title: null,
    input: { html: "PRIVATE_source_html" },
    output: {
      htmlRender: { attachmentId: "att-2", title: "SHOWN_chart", height: 300 },
      debug: "PRIVATE_render_log",
    },
  }),
  item({
    type: "dynamic_tool",
    toolName: "mcp__t3-code__send_to_user",
    title: null,
    input: {},
    output: { sentMessage: "SHOWN_draft" },
  }),
  item({
    type: "dynamic_tool",
    toolName: "imagine",
    input: { prompt: "PRIVATE_prompt" },
    output: [{ type: "text", text: "PRIVATE_log" }, image],
  }),
  item({
    type: "dynamic_tool",
    toolName: "leases.review",
    status: "failed",
    input: { property: "PRIVATE_failed_arg" },
    output: { [MCP_APP_OUTPUT_KEY]: app, result: { structuredContent: "PRIVATE_stack" } },
  }),
  item({
    type: "approval_request",
    requestId: "r1",
    requestKind: "command",
    prompt: "rm PRIVATE_settled_command",
    reason: "PRIVATE_why",
    options: [{ decision: "accept", label: "Always allow PRIVATE_rule" }],
  }),
  item({
    type: "approval_request",
    requestId: "r2",
    requestKind: "mcp-elicitation",
    status: "waiting",
    title: null,
    prompt: "SHOWN_app_question",
  }),
  item({
    type: "user_input_request",
    requestId: "r3",
    title: null,
    questions: [{ id: "q", header: "h", question: "SHOWN_pending_question", options: [] }],
  }),
  item({
    type: "proposed_plan",
    planId: "p1",
    markdown: "SHOWN_proposal",
    streaming: false,
    title: null,
  }),
  item({
    type: "todo_list",
    planId: "p2",
    title: null,
    explanation: "PRIVATE_rationale",
    steps: [{ id: "s", text: "SHOWN_step", status: "running" }],
  }),
  item({
    type: "notification",
    source: { kind: "monitor", pullRequest: { number: 1, title: "PRIVATE_pr" } },
    outcome: "completed",
    summary: "PRIVATE_summary",
    detail: "PRIVATE_detail",
  }),
  item({
    type: "subagent",
    subagentId: "node:1",
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: null,
    title: "SHOWN_task",
    prompt: "PRIVATE_brief",
    progress: "PRIVATE_progress",
    result: "PRIVATE_result",
  }),
  item({
    type: "error",
    failure: {
      class: "provider_error",
      message: "PRIVATE_stacktrace",
      code: "PRIVATE_code",
      retryable: true,
    },
  }),
  item({ type: "system_notice", message: "PRIVATE_notice" }),
  item({ type: "run_interrupt_request", message: "PRIVATE_interrupt" }),
  item({ type: "run_interrupt_result", message: "PRIVATE_interrupted" }),
  item({
    type: "compaction",
    driver: "codex",
    summary: "PRIVATE_compaction",
    beforeTokenCount: 10,
  }),
  item({
    type: "handoff",
    contextHandoffId: "h",
    fromProviderThreadIds: [],
    toProviderThreadId: "pt",
    fromProviderInstanceIds: [],
    toProviderInstanceId: "codex",
    strategy: "manual_context",
    summary: "PRIVATE_handoff",
  }),
  item({
    type: "checkpoint",
    checkpointId: "c",
    scopeId: "s",
    files: [{ path: "PRIVATE_checkpoint_file", kind: "modified", additions: 1, deletions: 0 }],
  }),
  item({
    type: "link_request",
    reason: "SHOWN_link_reason",
    linkStatus: "failed",
    failure: "PRIVATE_socket_error",
    title: null,
  }),
];

const shown = [
  "SHOWN_question",
  "SHOWN_answer",
  "SHOWN_report.xlsx",
  "SHOWN_property",
  "SHOWN_rent",
  "SHOWN_chart",
  "SHOWN_draft",
  "SHOWN_imagebytes",
  "SHOWN_app_question",
  "SHOWN_pending_question",
  "SHOWN_proposal",
  "SHOWN_step",
  "SHOWN_task",
  "SHOWN_link_reason",
];

const leaks = (value: unknown) => [...new Set(JSON.stringify(value).match(/PRIVATE_\w+/g))];

const turnItemEvent = (payload: OrchestrationV2TurnItem) =>
  ({
    id: `event:${payload.id}`,
    type: "turn-item.updated",
    threadId: payload.threadId,
    occurredAt: now,
    payload,
  }) as OrchestrationV2DomainEvent;

it("keeps business content and drops how the work was done, without touching the input", () => {
  const before = JSON.stringify(items);
  const projected = items.map(customerItem);

  assert.deepStrictEqual(leaks(projected), []);
  for (const marker of shown) assert.include(JSON.stringify(projected), marker);
  assert.strictEqual(JSON.stringify(items), before);
  for (const [index, result] of projected.entries()) {
    const source = items[index]!;
    assert.deepStrictEqual(
      [result.id, result.type, result.ordinal, result.status],
      [source.id, source.type, source.ordinal, source.status],
    );
    encodeItem(result);
    assert.strictEqual(customerItem(source), result);
    assert.deepStrictEqual(customerItem(result), result);
  }
});

it("survives the wire and detail projections and leaks through neither", () => {
  for (const project of [projectTurnItemForWire, projectTurnItemForDetail]) {
    const after = items.map((value) => project(customerItem(value)));
    const before = items.map((value) => customerItem(project(value)));
    assert.deepStrictEqual(leaks([after, before]), []);
    for (const marker of ["SHOWN_chart", "SHOWN_draft", "leases/review"]) {
      assert.include(JSON.stringify(after), marker);
      assert.include(JSON.stringify(before), marker);
    }
  }
  const detail = items.map((value) => projectTurnItemForDetail(customerItem(value)));
  assert.include(JSON.stringify(detail), "SHOWN_rent");
});

const pending = [
  item({
    type: "approval_request",
    requestId: "r9",
    requestKind: "command",
    status: "waiting",
    title: null,
    prompt: "SHOWN_decide_this",
  }),
];

it("shows a waiting request's command only to someone who can answer it", () => {
  assert.include(JSON.stringify(customerItem(pending[0]!)), "SHOWN_decide_this");
  assert.notInclude(JSON.stringify(customerReadOnly.item(pending[0]!)), "SHOWN_decide_this");
});

it("projects snapshots, history pages, stream items and every record event", () => {
  const thread = {
    id: "thread:1",
    title: "SHOWN_title",
    handoff: {
      state: "failed",
      handoffId: "h",
      environmentId: "e",
      label: "l",
      lastError: "PRIVATE_handoff_error",
    },
    rollbackFailure: { requestId: "c", message: "PRIVATE_rollback" },
    lastTitleRegeneration: {
      requestId: "c",
      status: "failed",
      completedAt: now,
      message: "PRIVATE_title_error",
    },
  };
  let messageCount = 0;
  const message = (role: string, createdBy: string, text: string) => ({
    id: `message:${++messageCount}`,
    role,
    createdBy,
    text,
    attachments: [],
  });
  const records = {
    messages: [
      message("user", "user", "SHOWN_question"),
      message("assistant", "agent", "SHOWN_answer"),
      message("system", "system", "PRIVATE_system_text"),
      {
        ...message("user", "system", "PRIVATE_wake"),
        notification: {
          source: { kind: "command" },
          outcome: "failed",
          summary: "PRIVATE_wake_summary",
          detail: "PRIVATE_wake_detail",
        },
      },
    ],
    runs: [
      {
        id: "run:1",
        outputSchema: { description: "PRIVATE_schema" },
        output: { value: { note: "PRIVATE_output" }, submittedAt: "2026-12-13T10:00:00Z" },
        restartCancelledBackgroundWork: [{ kind: "shell", label: "PRIVATE_command_label" }],
      },
    ],
    subagents: [
      {
        id: "node:1",
        title: "SHOWN_task",
        prompt: "PRIVATE_brief",
        progress: "PRIVATE_progress",
        result: "PRIVATE_result",
        workflow: { phases: [{ title: "PRIVATE_phase" }], agents: [] },
      },
    ],
    providerSessions: [
      {
        id: "ps",
        lastError: "PRIVATE_crash",
        extensionStatuses: [{ key: "k", text: "PRIVATE_x" }],
      },
    ],
    providerThreads: [
      {
        id: "pt",
        pendingBackgroundTasks: [{ taskId: "t", kind: "command", description: "PRIVATE_cmd" }],
        nativeMetadata: { title: "PRIVATE_native" },
        goal: { objective: "SHOWN_goal", status: "active", lastCheck: "PRIVATE_check" },
      },
    ],
    runtimeRequests: [
      {
        id: "r1",
        responseCapability: { type: "not_resumable", reason: "PRIVATE_reason" },
        answers: { q: "SHOWN_answer_given" },
      },
    ],
    plans: [{ id: "p", kind: "todo_list", steps: [], explanation: "PRIVATE_rationale" }],
    checkpoints: [{ id: "c", files: [{ path: "PRIVATE_file" }] }],
    contextHandoffs: [
      { id: "h", summaryText: "PRIVATE_summary", history: { coverage: "PRIVATE_history" } },
    ],
    contextTransfers: [{ id: "t", error: "PRIVATE_transfer_error" }],
  };
  const rows = items.map((value, position) => ({
    position,
    visibility: "local",
    sourceThreadId: value.threadId,
    sourceItemId: value.id,
    item: value,
  }));
  const projection = {
    thread,
    ...records,
    attempts: [],
    nodes: [],
    providerTurns: [],
    checkpointScopes: [],
    turnItems: items,
    visibleTurnItems: rows,
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const shell = customerShell({
    handoff: projection.thread.handoff,
    lastTitleRegeneration: projection.thread.lastTitleRegeneration,
    lastError: "PRIVATE_shell_error",
    pendingBackgroundTasks: [{ kind: "command", taskId: "task", description: "PRIVATE_command" }],
  });
  assert.deepStrictEqual(leaks(shell), []);
  const before = JSON.stringify(projection);

  const snapshot = customerThread(projection);
  assert.deepStrictEqual(leaks(snapshot), []);
  for (const marker of [...shown, "SHOWN_title", "SHOWN_goal", "SHOWN_answer_given"]) {
    assert.include(JSON.stringify(snapshot), marker);
  }
  assert.strictEqual(JSON.stringify(projection), before);
  assert.strictEqual(snapshot.visibleTurnItems[0]!.item, snapshot.turnItems[0]);

  const page = customerHistory({
    snapshotSequence: 1,
    items: rows,
    nextCursor: null,
    hasMoreHistory: false,
    subagents: projection.subagents,
    messages: projection.messages,
  } as unknown as OrchestrationV2ThreadHistoryPage);
  assert.deepStrictEqual(leaks(page), []);
  assert.strictEqual(page.items.length, items.length);

  const event = (type: string, payload: unknown) =>
    ({
      id: `event:${type}`,
      type,
      threadId: "thread:1",
      occurredAt: now,
      payload,
    }) as unknown as OrchestrationV2DomainEvent;
  const events = [
    event("thread.metadata-updated", thread),
    ...projection.messages.map((value) => event("message.updated", value)),
    event("run.updated", projection.runs[0]),
    event("run.background-work-cancelled", {
      runId: "run:1",
      restartCancelledBackgroundWork: [{ kind: "shell", label: "PRIVATE_command_label" }],
    }),
    event("run.output-submitted", {
      runId: "run:1",
      output: { value: "PRIVATE_output", submittedAt: "2026-12-13T10:00:00Z" },
    }),
    event("subagent.updated", projection.subagents[0]),
    event("provider-session.updated", projection.providerSessions[0]),
    event("provider-session.detached", { providerSessionId: "ps", reason: "PRIVATE_detach" }),
    event("provider-thread.updated", projection.providerThreads[0]),
    event("runtime-request.updated", projection.runtimeRequests[0]),
    event("plan.updated", projection.plans[0]),
    event("checkpoint.captured", projection.checkpoints[0]),
    event("context-handoff.updated", projection.contextHandoffs[0]),
    event("context-transfer.updated", projection.contextTransfers[0]),
    ...items.map(turnItemEvent),
  ];
  const live = events.map((value, sequence) =>
    customerStreamItem({ kind: "event", sequence, event: value }),
  );
  assert.deepStrictEqual(leaks(live), []);
  assert.deepStrictEqual(
    live.map((value) => (value.kind === "event" ? [value.sequence, value.event.type] : null)),
    events.map((value, sequence) => [sequence, value.type]),
  );
  for (const value of items) encodeEvent(customerEvent(turnItemEvent(value)));
});
