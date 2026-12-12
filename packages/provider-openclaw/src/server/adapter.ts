import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Read binary attachments in the async Gateway request.
import * as NodeFSP from "node:fs/promises";
import {
  ProviderDriverKind,
  type ProviderInstanceId,
  type OrchestrationV2ProviderTurn,
  type ModelSelection,
  type ChatAttachment,
} from "@t3tools/contracts";
import * as A from "@t3tools/provider-core/server/ProviderAdapter";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Cause from "effect/Cause";
import { capabilities } from "./capabilities.ts";
import { Gateway, GatewayRefusal, record, rows, type RecordValue } from "./gateway.ts";

export const driver = ProviderDriverKind.make("openclaw");
const ref = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
const error = (detail: string) => new A.ProviderAdapterProtocolError({ driver, detail });
const isRefusal = Schema.is(GatewayRefusal);
const isProtocolError = Schema.is(A.ProviderAdapterProtocolError);
const unsupported = () =>
  Effect.fail(error("This operation is unavailable on the OpenClaw Gateway"));
const selectedAgent = (selection: ModelSelection) =>
  getModelSelectionStringOptionValue(selection, "agent")?.toLowerCase();
function gatewayMessage({ appContext, message }: A.ProviderAdapterV2TurnInput) {
  if (!appContext?.length) return message.text;
  const notes = appContext.map(({ key, text, updatedAt }) => {
    const timestamp = updatedAt === undefined ? "" : ` updated_at="${updatedAt}"`;
    const content = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    return `<external_${key}${timestamp}>${content}</external_${key}>`;
  });
  return [...notes, message.text].join("\n\n");
}

function reply(payload: RecordValue) {
  const content = record(payload.message).content;
  return typeof content === "string"
    ? content
    : rows(content)
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("");
}

export function makeAdapter(
  instanceId: ProviderInstanceId,
  gateway: Pick<Gateway, "call" | "listen" | "queueAbort">,
  ids: IdAllocatorV2["Service"],
  resolvePath: (attachment: ChatAttachment) => string | null,
  resolveDefaultAgent: () => Promise<string>,
): A.ProviderAdapterV2["Service"] {
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: ({ current, target }) =>
      Effect.succeed(
        selectedAgent(current) === selectedAgent(target)
          ? { type: "apply_on_next_turn" }
          : { type: "create_with_handoff" },
      ),
    openSession: Effect.fn("OpenClaw.openSession")(function* (
      input: A.ProviderAdapterV2OpenSessionInput,
    ) {
      const { providerSessionId } = input;
      if (
        input.runtimePolicy.runtimeMode !== "full-access" ||
        input.runtimePolicy.interactionMode === "plan"
      )
        return yield* error("OpenClaw requires Full Access and uses Gateway permissions");
      const defaultAgent = yield* Effect.tryPromise({
        try: resolveDefaultAgent,
        catch: () => error("Could not discover the default OpenClaw agent"),
      });
      const agentPrefix = (selection: ModelSelection) => {
        const id = selectedAgent(selection) ?? defaultAgent;
        return /^[a-z0-9_-]+$/.test(id) ? "agent:" + id + ":t3:" : undefined;
      };
      const matches = (key: string | null | undefined, selection: ModelSelection) => {
        const prefix = agentPrefix(selection);
        return !!prefix && !!key?.startsWith(prefix);
      };
      const now = yield* DateTime.now;
      const queue = yield* Queue.unbounded<A.ProviderAdapterV2Event, Cause.Done>();
      const emit = (event: A.ProviderAdapterV2Event) => Queue.offerUnsafe(queue, event);
      let preparing = false;
      let active:
        | { stop: () => void; key: string; id: string; turnId: string; dispose: () => void }
        | undefined;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (active) {
            active.dispose();
            gateway.queueAbort(active.key, active.id);
          }
          Queue.endUnsafe(queue);
        }),
      );
      const runtime: A.ProviderAdapterV2SessionRuntime = {
        instanceId,
        driver,
        providerSessionId,
        events: Stream.fromQueue(queue),
        providerSession: {
          id: providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? "",
          model: input.modelSelection.model,
          capabilities,
          extensionStatuses: [],
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        ensureThread: ({
          existingProviderThread: old,
          threadId,
          modelSelection,
          forceNewNativeThread,
        }) =>
          Effect.flatMap(randomUuidV4, (uuid) =>
            Effect.try({
              try: () => {
                const prefix = agentPrefix(modelSelection);
                if (!prefix) throw error("Invalid OpenClaw agent");
                if (
                  old &&
                  !forceNewNativeThread &&
                  matches(old.nativeThreadRef?.nativeId, modelSelection)
                )
                  return { ...old, providerSessionId };
                const key =
                  (!forceNewNativeThread &&
                    matches(input.initialNativeThreadId, modelSelection) &&
                    input.initialNativeThreadId) ||
                  prefix + uuid;
                return {
                  id: ids.derive.providerThread({ driver, nativeThreadId: instanceId + ":" + key }),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: ref(key),
                  nativeConversationHeadRef: null,
                  status: "idle" as const,
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: now,
                  updatedAt: now,
                };
              },
              catch: () => error("Invalid agent selection"),
            }),
          ),
        // V2 recovers an incompatible native thread with a fresh session and context handoff.
        resumeThread: ({ providerThread, modelSelection }) =>
          matches(providerThread.nativeThreadRef?.nativeId, modelSelection ?? input.modelSelection)
            ? Effect.succeed({ ...providerThread, providerSessionId })
            : Effect.fail(
                new A.ProviderAdapterResumeThreadError({
                  driver,
                  providerSessionId,
                  providerThreadId: providerThread.id,
                  cause: "OpenClaw agent changed",
                }),
              ),
        steerTurn: unsupported,
        readThreadSnapshot: unsupported,
        respondToRuntimeRequest: unsupported,
        rollbackThread: unsupported,
        forkThread: unsupported,
        interruptTurn: ({ providerTurnId }) =>
          Effect.tryPromise({
            try: async () => {
              const run = active;
              if (!run || run.turnId !== providerTurnId) return;
              const response = await gateway.call("chat.abort", {
                sessionKey: run.key,
                runId: run.id,
              });
              if (response.aborted === true) run.stop();
              else if (active === run) throw error("Gateway did not abort the run");
            },
            catch: () => error("Gateway could not confirm Stop"),
          }),
        startTurn: (turn) =>
          Effect.flatMap(randomUuidV4, (uuid) =>
            Effect.tryPromise({
              try: async (signal) => {
                const { providerThread, modelSelection, message } = turn;
                const key = providerThread.nativeThreadRef?.nativeId;
                if (!key || !matches(key, modelSelection))
                  throw error("Start a new chat for the selected OpenClaw agent");
                if (
                  turn.runtimePolicy.runtimeMode !== "full-access" ||
                  turn.runtimePolicy.interactionMode === "plan"
                )
                  throw error("OpenClaw requires Full Access and uses Gateway permissions");
                if (active || preparing) throw error("A Gateway turn is already running");
                preparing = true;
                try {
                  const attachments = await Promise.all(
                    message.attachments.map(async (a) => {
                      const path = resolvePath(a);
                      if (!path || !a.mimeType.startsWith("image/"))
                        throw error("OpenClaw accepts image attachments only");
                      return {
                        type: "image",
                        mimeType: a.mimeType,
                        content: (await NodeFSP.readFile(path)).toString("base64"),
                      };
                    }),
                  );
                  await gateway.call("sessions.patch", {
                    key,
                    model: modelSelection.model === "default" ? null : modelSelection.model,
                  });
                  signal.throwIfAborted();
                  const id = uuid;
                  const { providerTurnId, finish, dispose, abortRemote } = trackTurn(
                    turn,
                    key,
                    id,
                    gateway,
                    ids,
                    emit,
                    () => {
                      active = undefined;
                    },
                  );
                  active = {
                    id,
                    key,
                    turnId: providerTurnId,
                    dispose,
                    stop: () => finish("interrupted"),
                  };
                  try {
                    const result = await gateway.call("chat.send", {
                      sessionKey: key,
                      message: gatewayMessage(turn),
                      deliver: false,
                      idempotencyKey: id,
                      thinking: getModelSelectionStringOptionValue(modelSelection, "thinking"),
                      attachments,
                    });
                    if (result.runId !== id) finish("failed");
                  } catch (cause) {
                    const refused = isRefusal(cause);
                    finish("failed", refused);
                    if (!refused) abortRemote();
                  }
                } finally {
                  preparing = false;
                }
              },
              catch: (cause) =>
                new A.ProviderAdapterTurnStartError({
                  driver,
                  threadId: turn.threadId,
                  runId: turn.runId,
                  providerThreadId: turn.providerThread.id,
                  refusedBeforePrompt: true,
                  cause: isProtocolError(cause) ? cause : "Could not prepare OpenClaw chat",
                }),
            }),
          ),
      };
      return runtime;
    }),
  };
}

// Register before chat.send so even a final event racing the RPC acknowledgement is observed.
function trackTurn(
  turn: A.ProviderAdapterV2TurnInput,
  key: string,
  id: string,
  gateway: Pick<Gateway, "listen" | "queueAbort">,
  ids: IdAllocatorV2["Service"],
  emit: (event: A.ProviderAdapterV2Event) => void,
  onSettled: () => void,
) {
  let settled = false;
  const { threadId, runId, rootNodeId, providerThread } = turn;
  const startedAt = DateTime.nowUnsafe();
  const providerThreadId = providerThread.id,
    providerTurnId = ids.derive.providerTurn({ driver, nativeTurnId: id });
  const providerTurn: OrchestrationV2ProviderTurn = {
    id: providerTurnId,
    providerThreadId,
    nodeId: rootNodeId,
    runAttemptId: turn.attemptId,
    nativeTurnRef: ref(id),
    nativeThreadRef: ref(key),
    ordinal: turn.providerTurnOrdinal,
    status: "running",
    startedAt,
    completedAt: null,
  };
  const items = new Map<string, { ordinal: number; startedAt: DateTime.Utc }>();
  const tools = new Map<string, RecordValue>();
  let text = "",
    reasoning = "",
    outputTokens = 0;
  function publish(
    kind: "assistant_message" | "reasoning" | "dynamic_tool",
    value: string,
    done: boolean,
    data: RecordValue = {},
  ) {
    const nativeItemId = id + ":" + kind + ":" + String(data.toolCallId ?? "");
    const identity = { driver, nativeItemId },
      nodeId = ids.derive.nodeFromProviderItem(identity);
    const updatedAt = DateTime.nowUnsafe(),
      completedAt = done ? updatedAt : null;
    const item = items.get(nativeItemId) ?? {
      startedAt: updatedAt,
      ordinal: turn.providerTurnOrdinal * 10000 + items.size + 1,
    };
    items.set(nativeItemId, item);
    const status = done
      ? data.isError
        ? ("failed" as const)
        : ("completed" as const)
      : ("running" as const);
    const common = {
      threadId,
      runId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: ref(nativeItemId),
      startedAt: item.startedAt,
      completedAt,
      status,
    };
    emit({
      type: "node.updated",
      driver,
      node: {
        ...common,
        id: nodeId,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind: kind === "dynamic_tool" ? "tool_call" : kind,
        countsForRun: false,
        runtimeRequestId: null,
        checkpointScopeId: null,
      },
    });
    const fields = {
      ...common,
      id: ids.derive.turnItemFromProviderItem(identity),
      nodeId,
      ordinal: item.ordinal,
      parentItemId: null,
      title: null,
      updatedAt,
    };
    if (kind === "dynamic_tool") {
      const toolName = String(data.name ?? "Tool");
      emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...fields,
          type: kind,
          title: toolName,
          toolName,
          input: data.args ?? {},
          output: data.result ?? data.partialResult,
        },
      });
    } else if (kind === "reasoning")
      emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...fields, type: kind, text: value, streaming: !done },
      });
    else {
      const messageId = ids.derive.messageFromProviderItem(identity);
      emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...fields,
          type: kind,
          messageId,
          text: value,
          streaming: !done,
        },
      });
      emit({
        type: "message.updated",
        driver,
        message: {
          id: messageId,
          threadId,
          runId,
          nodeId,
          role: "assistant",
          text: value,
          attachments: [],
          streaming: !done,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: item.startedAt,
          updatedAt,
        },
      });
    }
  }
  function abortRemote() {
    gateway.queueAbort(key, id);
  }
  function finish(status: "completed" | "interrupted" | "failed", promptDropped = false) {
    if (settled) return;
    settled = true;
    dispose();
    onSettled();
    if (text) publish("assistant_message", text, true);
    if (reasoning) publish("reasoning", reasoning, true);
    for (const tool of tools.values())
      publish("dynamic_tool", "", true, { ...tool, isError: true });
    const completedAt = DateTime.nowUnsafe();
    emit({
      type: "provider_turn.updated",
      driver,
      threadId,
      providerTurn: {
        ...providerTurn,
        status,
        completedAt,
        ...(promptDropped ? { promptDropped: true as const } : {}),
        ...(outputTokens
          ? {
              turnTokenUsage: {
                usageScope: "main_agent" as const,
                usageStatus: "partial" as const,
                hasSubagents: false,
                outputTokens,
              },
            }
          : {}),
      },
    });
    const terminal = {
      type: "turn.terminal" as const,
      driver,
      providerThreadId,
      providerTurnId,
      runOrdinal: turn.runOrdinal,
      threadDisposition: "reusable" as const,
    };
    if (status === "failed")
      emit({
        ...terminal,
        status,
        ...(promptDropped ? { promptDropped: true as const } : {}),
        failureItemOrdinal: turn.providerTurnOrdinal * 10000 + items.size + 1,
        failure: {
          class: "provider_error",
          message: promptDropped
            ? "OpenClaw refused the prompt. Check the model, attachments and Gateway permissions."
            : "OpenClaw failed or disconnected. Check the Gateway session before retrying.",
          code: null,
          retryable: null,
        },
      });
    else emit({ ...terminal, status, failure: null });
  }
  const dispose = gateway.listen(id, (event, p) => {
    if (event === "disconnect") {
      abortRemote();
      finish("failed");
      return;
    }
    if (p.sessionKey !== key) return;
    const data = record(p.data);
    if (event === "agent") {
      if (p.stream === "usage" && typeof data.outputTokens === "number")
        outputTokens = data.outputTokens;
      if (p.stream === "thinking" && typeof data.text === "string") {
        reasoning = data.text;
        publish("reasoning", reasoning, false);
      }
      if (p.stream === "tool" && typeof data.toolCallId === "string") {
        const tool = { ...tools.get(data.toolCallId), ...data },
          done = data.phase === "result";
        if (done) tools.delete(data.toolCallId);
        else tools.set(data.toolCallId, tool);
        publish("dynamic_tool", "", done, tool);
      }
    }
    if (event !== "chat") return;
    if (p.state === "delta") {
      text =
        reply(p) ||
        (typeof p.deltaText === "string" ? (p.replace ? "" : text) + p.deltaText : text);
      if (text) publish("assistant_message", text, false);
    } else if (p.state === "final" || p.state === "aborted" || p.state === "error") {
      text = reply(p) || text;
      finish(p.state === "final" ? "completed" : p.state === "aborted" ? "interrupted" : "failed");
    }
  });

  emit({ type: "provider_turn.updated", driver, threadId, providerTurn });
  return { providerTurnId, finish, dispose, abortRemote };
}
