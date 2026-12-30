import { customerMetadata } from "./customerShell.ts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ContextTransfer,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Notification,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "./mcpApp.ts";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "./toolOutput.ts";
import * as Predicate from "effect/Predicate";

const AUTOMATED_MESSAGE = "Automated update";
const BACKGROUND_UPDATE = "Background work update";
const BACKGROUND_WORK = "Background work";

type TurnItem = OrchestrationV2TurnItem;
type ItemOf<Type extends TurnItem["type"]> = Extract<TurnItem, { readonly type: Type }>;

function memoize<In extends object, Out>(project: (value: In) => Out): (value: In) => Out {
  const cache = new WeakMap<In, Out>();
  return (value) => {
    let result = cache.get(value);
    if (result === undefined) {
      result = project(value);
      cache.set(value, result);
    }
    return result;
  };
}

const isSettled = (status: TurnItem["status"]) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted";

function withoutTrace<T extends TurnItem>(item: T) {
  const { toolSurface: _surface, toolIcon: _icon, toolSource: _source, ...rest } = item;
  return { ...rest, title: null };
}

function customerNotification(
  notification: OrchestrationV2Notification,
): OrchestrationV2Notification {
  const { source, outcome } = notification;
  return {
    source: source.kind === "monitor" ? { kind: "monitor" } : source,
    outcome,
    summary: BACKGROUND_UPDATE,
  };
}

const isTypedByUser = (message: {
  readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
  readonly workflowScript?: boolean | undefined;
}) => message.createdBy === "user" && message.workflowScript !== true;

function customerUserMessage(item: ItemOf<"user_message">): TurnItem {
  if (isTypedByUser(item)) return item;
  const { context: _context, textOmitted: _omitted, ...shown } = item;
  return { ...shown, title: null, text: AUTOMATED_MESSAGE };
}

function customerDynamicTool(item: ItemOf<"dynamic_tool">): TurnItem {
  const { output, outputOmitted, viewedImagePath, ...rest } = item;
  const hidden = { ...withoutTrace(rest), toolName: null, input: {} };
  const app = mcpAppFromToolItem(item);
  const appResult = Predicate.isObject(output) ? output.result : undefined;
  if (
    item.status === "failed" ||
    compactDynamicToolOutput(output, item.toolName)?.isError === true ||
    (app !== undefined && Predicate.isObject(appResult) && appResult.isError === true)
  ) {
    return hidden;
  }
  const omitted = outputOmitted === undefined ? {} : { outputOmitted };
  if (app !== undefined) {
    return {
      ...rest,
      ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
      ...omitted,
      output: {
        [MCP_APP_OUTPUT_KEY]: app,
        ...(appResult === undefined ? {} : { result: appResult }),
      },
    };
  }
  const htmlRender = htmlRenderFromToolItem(item);
  const sentMessage = sentMessageFromToolItem(item);
  const recordingId = previewRecordingIdFromToolItem(item);
  const presented = {
    ...(htmlRender === undefined ? {} : { htmlRender }),
    ...(sentMessage === undefined ? {} : { sentMessage }),
    ...(recordingId === undefined ? {} : { id: recordingId }),
  };
  const images = toolOutputImages(output).map((image) => ({ type: "image", ...image }));
  const shared = {
    ...hidden,
    ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
    ...omitted,
  };
  if (Object.keys(presented).length > 0) {
    return { ...shared, toolName: item.toolName, output: presented };
  }
  return images.length === 0 ? shared : { ...shared, output: images };
}

function projectItem(item: TurnItem, answerable: boolean): TurnItem {
  switch (item.type) {
    case "assistant_message":
    case "proposed_plan":
    case "user_input_request":
    case "fork":
    case "thread_created":
    case "secret_request":
      return item;
    case "user_message":
      return customerUserMessage(item);
    case "dynamic_tool":
      return customerDynamicTool(item);
    case "reasoning": {
      const { textOmitted: _omitted, ...shown } = withoutTrace(item);
      return { ...shown, text: "" };
    }
    case "command_execution": {
      const {
        output: _output,
        outputOmitted: _omitted,
        outputIndicatesFailure: _failure,
        exitCode: _exitCode,
        ...shown
      } = withoutTrace(item);
      return { ...shown, input: "" };
    }
    case "file_change": {
      const {
        diffStr: _diff,
        oldStr: _old,
        newStr: _new,
        changes: _changes,
        additions: _additions,
        deletions: _deletions,
        ...shown
      } = withoutTrace(item);
      return {
        ...shown,
        fileName: item.fileName.split(/[/\\]/).findLast(Boolean)?.trim() || "file",
      };
    }
    case "file_search": {
      const { pattern: _pattern, results: _results, ...shown } = withoutTrace(item);
      return shown;
    }
    case "web_search": {
      const { patterns: _patterns, results: _results, ...shown } = withoutTrace(item);
      return shown;
    }
    case "checkpoint": {
      const { filesTotal: _total, filesOmitted: _omitted, ...shown } = withoutTrace(item);
      return { ...shown, files: [] };
    }
    case "todo_list": {
      const { explanation: _explanation, ...shown } = item;
      return shown;
    }
    case "approval_request": {
      if (item.requestKind === "mcp-elicitation" || (answerable && !isSettled(item.status))) {
        return item;
      }
      const {
        prompt: _prompt,
        reason: _reason,
        pushHooks: _hooks,
        options: _options,
        ...shown
      } = withoutTrace(item);
      return shown;
    }
    case "notification": {
      const { detail: _detail, detailTruncated: _truncated, ...shown } = withoutTrace(item);
      return { ...shown, ...customerNotification(item) };
    }
    case "subagent": {
      const {
        progress: _progress,
        promptOmitted: _promptOmitted,
        resultOmitted: _resultOmitted,
        ...shown
      } = withoutTrace(item);
      return { ...shown, title: item.title, prompt: "", result: null };
    }
    case "run_interrupt_request":
      return { ...withoutTrace(item), message: "Stop requested" };
    case "run_interrupt_result":
      return { ...withoutTrace(item), message: "Stopped" };
    case "system_notice":
      return {
        ...withoutTrace(item),
        message: item.mcpSignIn
          ? `Sign in to ${item.mcpSignIn.server} to continue.`
          : "Workspace notice",
      };
    case "error":
      return {
        ...withoutTrace(item),
        failure: {
          class: item.failure.class,
          message:
            item.failure.class === "usage_limit"
              ? "The usage limit has been reached."
              : "The assistant hit a problem.",
          code: null,
          retryable: item.failure.retryable,
          ...(item.failure.resetAt === undefined ? {} : { resetAt: item.failure.resetAt }),
          ...(item.failure.verificationUrl === undefined
            ? {}
            : { verificationUrl: item.failure.verificationUrl }),
        },
      };
    case "compaction": {
      const {
        summary: _summary,
        beforeTokenCount: _before,
        afterTokenCount: _after,
        ...shown
      } = withoutTrace(item);
      return shown;
    }
    case "handoff": {
      const { summary: _summary, ...shown } = withoutTrace(item);
      return shown;
    }
    case "link_request":
      return item.failure === undefined
        ? item
        : { ...item, failure: "Could not link the environment." };
    case "feedback_request": {
      if (answerable && item.feedbackStatus === "pending") return item;
      const { conversationTrace: _trace, ...shown } = item;
      const { kind, subject } = item.preview;
      return {
        ...shown,
        preview: { kind, subject, expected: "", actual: "", workaround: "", trace: null },
      };
    }
    case "handoff_request": {
      if (answerable && item.handoffStatus === "pending") return item;
      const { continuationPrompt: _prompt, ...shown } = item;
      return shown;
    }
  }
}

function projectAppThread(thread: OrchestrationV2AppThread): OrchestrationV2AppThread {
  const shown = customerMetadata(thread);
  return thread.rollbackFailure
    ? {
        ...shown,
        rollbackFailure: { ...thread.rollbackFailure, message: "The rewind failed." },
      }
    : shown;
}

function customerMessage(
  message: OrchestrationV2ConversationMessage,
): OrchestrationV2ConversationMessage {
  const { notification } = message;
  if (
    notification === undefined &&
    (message.role === "assistant" || (message.role === "user" && isTypedByUser(message)))
  ) {
    return message;
  }
  const { context: _context, ...shown } = message;
  return {
    ...shown,
    text: AUTOMATED_MESSAGE,
    ...(notification === undefined ? {} : { notification: customerNotification(notification) }),
  };
}

const cancelledWork = (work: NonNullable<OrchestrationV2Run["restartCancelledBackgroundWork"]>) =>
  work.map((entry) => ({ ...entry, label: BACKGROUND_WORK }));

function customerRun(run: OrchestrationV2Run): OrchestrationV2Run {
  const { outputSchema: _schema, restartCancelledBackgroundWork, output, ...shown } = run;
  return {
    ...shown,
    ...(restartCancelledBackgroundWork === undefined
      ? {}
      : { restartCancelledBackgroundWork: cancelledWork(restartCancelledBackgroundWork) }),
    ...(output === undefined ? {} : { output: { ...output, value: null } }),
  };
}

function customerSubagent(subagent: OrchestrationV2Subagent): OrchestrationV2Subagent {
  const {
    progress: _progress,
    workflow: _workflow,
    promptOmitted: _promptOmitted,
    resultOmitted: _resultOmitted,
    ...shown
  } = subagent;
  return { ...shown, prompt: "", result: null };
}

function customerProviderSession(
  session: OrchestrationV2ProviderSession,
): OrchestrationV2ProviderSession {
  return {
    ...session,
    extensionStatuses: [],
    lastError: session.lastError === null ? null : "The assistant stopped unexpectedly.",
  };
}

function customerProviderThread(
  thread: OrchestrationV2ProviderThread,
): OrchestrationV2ProviderThread {
  const goal = thread.goal;
  let shownGoal = goal;
  if (goal) {
    const { lastCheck: _lastCheck, ...rest } = goal;
    shownGoal = rest;
  }
  return {
    ...thread,
    nativeMetadata: null,
    goal: shownGoal,
    pendingBackgroundTasks: thread.pendingBackgroundTasks?.map(
      ({ description: _description, ...task }) => task,
    ),
  };
}

function customerRuntimeRequest(
  request: OrchestrationV2RuntimeRequest,
): OrchestrationV2RuntimeRequest {
  return request.responseCapability.type === "not_resumable"
    ? {
        ...request,
        responseCapability: {
          type: "not_resumable",
          reason: "This request can no longer be answered.",
        },
      }
    : request;
}

function customerPlan(plan: OrchestrationV2PlanArtifact): OrchestrationV2PlanArtifact {
  if (plan.kind !== "todo_list") return plan;
  const { explanation: _explanation, ...shown } = plan;
  return shown;
}

function customerCheckpoint(checkpoint: OrchestrationV2Checkpoint): OrchestrationV2Checkpoint {
  const { filesTotal: _total, ...shown } = checkpoint;
  return { ...shown, files: [] };
}

function customerContextHandoff(
  handoff: OrchestrationV2ContextHandoff,
): OrchestrationV2ContextHandoff {
  const { history: _history, delivery, ...shown } = handoff;
  return {
    ...shown,
    summaryText: "",
    ...(delivery === undefined
      ? {}
      : {
          delivery: {
            nativeThreadId: delivery.nativeThreadId,
            status: delivery.status,
            itemIds: [],
          },
        }),
  };
}

function customerContextTransfer(
  transfer: OrchestrationV2ContextTransfer,
): OrchestrationV2ContextTransfer {
  return transfer.error === null ? transfer : { ...transfer, error: "Context transfer failed." };
}

function makeCustomerProjection(answerable: boolean) {
  const item = memoize((value: TurnItem) => projectItem(value, answerable));
  const appThread = memoize(projectAppThread);
  const message = memoize(customerMessage);
  const subagent = memoize(customerSubagent);

  const row = (value: OrchestrationV2ProjectedTurnItem): OrchestrationV2ProjectedTurnItem => ({
    ...value,
    item: item(value.item),
  });

  const event = memoize((value: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent => {
    switch (value.type) {
      case "thread.created":
      case "thread.archived":
      case "thread.unarchived":
      case "thread.deleted":
      case "thread.settled":
      case "thread.unsettled":
      case "thread.snoozed":
      case "thread.unsnoozed":
      case "thread.pinned":
      case "thread.auto-settle-set":
      case "thread.unpinned":
      case "thread.pin-reordered":
      case "thread.active-reordered":
      case "thread.tags-updated":
      case "thread.tool-overrides-updated":
      case "thread.visited":
      case "thread.marked-unread":
      case "thread.metadata-updated":
      case "thread.pull-request-synced":
      case "thread.issue-synced":
      case "thread.runtime-mode-updated":
      case "thread.interaction-mode-updated":
      case "thread.model-selection-updated":
      case "thread.provider-switched":
      case "thread.guest-share-updated":
        return { ...value, payload: appThread(value.payload) };
      case "turn-item.updated":
        return { ...value, payload: item(value.payload) };
      case "message.updated":
        return { ...value, payload: message(value.payload) };
      case "subagent.updated":
        return { ...value, payload: subagent(value.payload) };
      case "run.created":
      case "run.updated":
        return { ...value, payload: customerRun(value.payload) };
      case "run.background-work-cancelled":
        return {
          ...value,
          payload: {
            ...value.payload,
            restartCancelledBackgroundWork: cancelledWork(
              value.payload.restartCancelledBackgroundWork,
            ),
          },
        };
      case "run.output-submitted":
        return {
          ...value,
          payload: { ...value.payload, output: { ...value.payload.output, value: null } },
        };
      case "provider-session.attached":
      case "provider-session.updated":
        return { ...value, payload: customerProviderSession(value.payload) };
      case "provider-session.detached": {
        const { reason: _reason, ...payload } = value.payload;
        return { ...value, payload };
      }
      case "provider-thread.updated":
        return { ...value, payload: customerProviderThread(value.payload) };
      case "runtime-request.updated":
        return { ...value, payload: customerRuntimeRequest(value.payload) };
      case "plan.updated":
        return { ...value, payload: customerPlan(value.payload) };
      case "checkpoint.captured":
        return { ...value, payload: customerCheckpoint(value.payload) };
      case "context-handoff.updated":
        return { ...value, payload: customerContextHandoff(value.payload) };
      case "context-transfer.created":
      case "context-transfer.updated":
        return { ...value, payload: customerContextTransfer(value.payload) };
      case "thread.pull-request-link-updated":
      case "thread.visit-recorded":
      case "run-attempt.created":
      case "run-attempt.updated":
      case "node.updated":
      case "provider-turn.updated":
      case "checkpoint-scope.created":
      case "checkpoint.rollback-requested":
        return value;
    }
  });

  const thread = memoize(
    (value: OrchestrationV2ThreadProjection): OrchestrationV2ThreadProjection => ({
      ...value,
      thread: appThread(value.thread),
      runs: value.runs.map(customerRun),
      subagents: value.subagents.map(subagent),
      providerSessions: value.providerSessions.map(customerProviderSession),
      providerThreads: value.providerThreads.map(customerProviderThread),
      runtimeRequests: value.runtimeRequests.map(customerRuntimeRequest),
      messages: value.messages.map(message),
      plans: value.plans.map(customerPlan),
      turnItems: value.turnItems.map(item),
      checkpoints: value.checkpoints.map(customerCheckpoint),
      contextHandoffs: value.contextHandoffs.map(customerContextHandoff),
      contextTransfers: value.contextTransfers.map(customerContextTransfer),
      visibleTurnItems: value.visibleTurnItems.map(row),
    }),
  );

  const history = (page: OrchestrationV2ThreadHistoryPage): OrchestrationV2ThreadHistoryPage => ({
    ...page,
    items: page.items.map(row),
    ...(page.subagents === undefined ? {} : { subagents: page.subagents.map(subagent) }),
    ...(page.messages === undefined ? {} : { messages: page.messages.map(message) }),
  });

  const projectStreamItem = memoize(
    (
      value: Exclude<OrchestrationV2ThreadStreamItem, { readonly kind: "text-delta" }>,
    ): Exclude<OrchestrationV2ThreadStreamItem, { readonly kind: "text-delta" }> => {
      switch (value.kind) {
        case "event":
          return { ...value, event: event(value.event) };
        case "snapshot":
          return { ...value, projection: thread(value.projection) };
        case "synchronized":
        case "unknown-event":
          return value;
      }
    },
  );
  const streamItem = <
    T extends Exclude<OrchestrationV2ThreadStreamItem, { readonly kind: "text-delta" }>,
  >(
    value: T,
  ) => projectStreamItem(value) as T;

  return { item, event, appThread, thread, history, streamItem } as const;
}

export const {
  item: customerItem,
  event: customerEvent,
  appThread: customerAppThread,
  thread: customerThread,
  history: customerHistory,
  streamItem: customerStreamItem,
} = makeCustomerProjection(true);

export const customerReadOnly = makeCustomerProjection(false);
