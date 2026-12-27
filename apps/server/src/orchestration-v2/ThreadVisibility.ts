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
  customerAppThread,
  customerItem,
  customerOwner,
  customerReadOnly,
} from "@t3tools/shared/customerProjection";

export { restrictedThreadDetails } from "./RestrictedThreadDetails.ts";
const unchanged = <T>(value: T) => value;
export function projectThreadItems(
  item: (value: OrchestrationV2TurnItem) => OrchestrationV2TurnItem,
) {
  const row = (value: OrchestrationV2ProjectedTurnItem) => {
    const shown = item(value.item);
    return shown === value.item ? value : { ...value, item: shown };
  };
  return {
    item,
    row,
    thread: (value: OrchestrationV2ThreadProjection) => ({
      ...value,
      turnItems: value.turnItems.map(item),
      visibleTurnItems: value.visibleTurnItems.map(row),
    }),
    event: (value: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent =>
      value.type === "turn-item.updated" ? { ...value, payload: item(value.payload) } : value,
    history: (page: OrchestrationV2ThreadHistoryPage) => ({ ...page, items: page.items.map(row) }),
  };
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
  row: unchanged<OrchestrationV2ProjectedTurnItem>,
  thread: unchanged<OrchestrationV2ThreadProjection>,
  event: unchanged<OrchestrationV2DomainEvent>,
  history: unchanged<OrchestrationV2ThreadHistoryPage>,
};
const inspection = projectThreadItems((item) =>
  item.type === "reasoning" && item.providerSummary !== true ? customerItem(item) : item,
);

export function threadVisibility(restricted: boolean, scopes: Iterable<AuthEnvironmentScope> = []) {
  const permissions = new Set(scopes);
  const inspect = restricted && permissions.has(AuthOrchestrationInspectScope);
  const customer = restricted && !inspect;
  const projection = !restricted
    ? standard
    : inspect
      ? inspection
      : permissions.has(AuthOrchestrationOperateScope)
        ? customerOwner
        : customerReadOnly;
  return {
    inspect,
    appThread: customer ? customerAppThread : unchanged,
    shellRow: customer ? customerShell : unchanged,
    detail: (result: OrchestrationV2GetTurnItemResult) =>
      result.item === null || !restricted ? result : { item: projection.item(result.item) },
    row: projection.row,
    thread: projection.thread,
    event: projection.event,
    history: projection.history,
    shell: customer ? customerShellSnapshot : unchanged,
    shellUpdate: customer ? safeShellUpdate : unchanged<OrchestrationV2ShellStreamItem>,
  };
}
