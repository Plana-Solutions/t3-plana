import { customerShell, customerShellSnapshot } from "@t3tools/shared/customerShell";
import {
  AuthOrchestrationInspectScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  customerReadOnly,
  customerAppThread,
  customerEvent,
  customerHistory,
  customerItem,
  customerThread,
} from "@t3tools/shared/customerProjection";

export { restrictedThreadDetails } from "./RestrictedThreadDetails.ts";
const unchanged = <T>(value: T) => value;
const inspectedItem = (item: OrchestrationV2TurnItem) =>
  item.type === "reasoning" && item.providerSummary !== true ? customerItem(item) : item;
const inspectedRow = (row: OrchestrationV2ProjectedTurnItem) => {
  const item = inspectedItem(row.item);
  return item === row.item ? row : { ...row, item };
};
function inspectedThread(projection: OrchestrationV2ThreadProjection) {
  return {
    ...projection,
    turnItems: projection.turnItems.map(inspectedItem),
    visibleTurnItems: projection.visibleTurnItems.map(inspectedRow),
  };
}
function inspectedEvent(event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent {
  return event.type === "turn-item.updated"
    ? { ...event, payload: inspectedItem(event.payload) }
    : event;
}
function inspectedHistory(page: OrchestrationV2ThreadHistoryPage) {
  return { ...page, items: page.items.map(inspectedRow) };
}

function safeShellUpdate(update: OrchestrationV2ShellStreamItem): OrchestrationV2ShellStreamItem {
  switch (update.kind) {
    case "snapshot":
      return { ...update, snapshot: customerShellSnapshot(update.snapshot) };
    case "thread.updated":
      return { ...update, thread: customerShell(update.thread) };
    case "thread.patched":
      return { ...update, patch: customerShell(update.patch) };
    default:
      return update;
  }
}

const standard = {
  item: unchanged<OrchestrationV2TurnItem>,
  thread: unchanged<OrchestrationV2ThreadProjection>,
  event: unchanged<OrchestrationV2DomainEvent>,
  history: unchanged<OrchestrationV2ThreadHistoryPage>,
};
const inspection = {
  item: inspectedItem,
  thread: inspectedThread,
  event: inspectedEvent,
  history: inspectedHistory,
};
const owner = {
  item: customerItem,
  thread: customerThread,
  event: customerEvent,
  history: customerHistory,
};

export function threadVisibility(restricted: boolean, scopes: Iterable<AuthEnvironmentScope> = []) {
  const permissions = new Set(scopes);
  const inspect = restricted && permissions.has(AuthOrchestrationInspectScope);
  const customer = restricted && !inspect;
  const projection = !restricted
    ? standard
    : inspect
      ? inspection
      : permissions.has(AuthOrchestrationOperateScope)
        ? owner
        : customerReadOnly;
  return {
    inspect,
    appThread: customer ? customerAppThread : unchanged,
    shellRow: customer ? customerShell : unchanged,
    detail: (result: OrchestrationV2GetTurnItemResult) =>
      result.item === null || !restricted ? result : { item: projection.item(result.item) },
    row: (row: OrchestrationV2ProjectedTurnItem) =>
      restricted ? { ...row, item: projection.item(row.item) } : row,
    thread: projection.thread,
    event: projection.event,
    history: projection.history,
    shell: customer ? customerShellSnapshot : unchanged,
    shellUpdate: customer ? safeShellUpdate : unchanged<OrchestrationV2ShellStreamItem>,
  };
}
