import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellPatch,
} from "@t3tools/contracts";
export function customerMetadata<
  T extends Pick<OrchestrationV2ThreadShell, "handoff" | "lastTitleRegeneration">,
>(thread: T): T {
  const { handoff, lastTitleRegeneration } = thread;
  let shownHandoff = handoff;
  if (handoff?.state === "pending" || handoff?.state === "departing") {
    const { continuationPrompt: _prompt, ...rest } = handoff;
    shownHandoff = rest;
  } else if (handoff?.state === "failed") {
    shownHandoff = { ...handoff, lastError: "The move failed." };
  }
  if (shownHandoff === handoff && lastTitleRegeneration?.message === undefined) return thread;
  return {
    ...thread,
    ...(shownHandoff === undefined ? {} : { handoff: shownHandoff }),
    ...(lastTitleRegeneration?.message === undefined
      ? {}
      : {
          lastTitleRegeneration: {
            ...lastTitleRegeneration,
            message: "Could not rename the thread.",
          },
        }),
  };
}

export function customerShell<
  T extends OrchestrationV2ThreadShell | OrchestrationV2ThreadShellPatch,
>(row: T): T {
  const tasks = row.pendingBackgroundTasks;
  const hasDescriptions = tasks?.some((task) => task.description !== undefined);
  const hasError = row.lastError || row.lastErrorCode || row.lastErrorClass;
  const shown = customerMetadata(row);
  if (!hasError && !hasDescriptions) return shown;
  return {
    ...shown,
    ...(tasks && hasDescriptions
      ? { pendingBackgroundTasks: tasks.map(({ description: _description, ...task }) => task) }
      : {}),
    ...("lastError" in row
      ? { lastError: row.lastError ? "Something went wrong. Please try again." : null }
      : {}),
    ...(hasError ? { lastErrorClass: null, lastErrorCode: null } : {}),
  };
}
export function customerShellSnapshot<
  T extends {
    readonly threads: readonly OrchestrationV2ThreadShell[];
    readonly archivedThreads?: readonly OrchestrationV2ThreadShell[];
  },
>(snapshot: T): T {
  return {
    ...snapshot,
    threads: snapshot.threads.map(customerShell),
    ...(snapshot.archivedThreads
      ? { archivedThreads: snapshot.archivedThreads.map(customerShell) }
      : {}),
  };
}
