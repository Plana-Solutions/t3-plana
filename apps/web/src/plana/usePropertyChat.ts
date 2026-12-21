import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { newMessageId, newThreadId } from "../lib/utils";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
  resolveSelectableProviderInstanceEntry,
} from "../providerInstances";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";

export function usePropertyChat(environmentId: EnvironmentId) {
  const gt = useGT();
  const router = useRouter();
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  if (!scratchWorkspaceRootFor(environmentId)) return null;

  return async (title: string, text: string) => {
    const project = await openScratchProject(environmentId);
    const config = readEnvironment(environmentId)?.serverConfig;
    if (!project || !config) return false;
    const { settings } = config;
    const providers = readEnvironmentProviders(environmentId) ?? [];
    const projectId = project.id;
    const defaults = resolveProjectSettings(settings, projectId, project).settings;
    const { stickyActiveProvider, stickyModelSelectionByProvider } =
      useComposerDraftStore.getState();
    const savedSelection =
      stickyActiveProvider &&
      resolveSelectableProviderInstanceEntry(
        providerInstanceEntriesFor(providers, settings, projectId),
        stickyActiveProvider,
      )?.instanceId === stickyActiveProvider
        ? stickyModelSelectionByProvider[stickyActiveProvider]
        : null;
    const { selection: modelSelection } = resolveNewThreadModelSelection({
      defaultSelection:
        defaults.defaultModelSelection ??
        savedSelection ??
        resolveProjectDefaultProviderModelSelection(providers, settings, projectId),
      fallbackSelection: settings.fallbackModelSelection ?? null,
      providers,
      settings,
      projectId,
      now: Date.now(),
    });
    if (!modelSelection) return false;

    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    const options = {
      modelSelection,
      runtimeMode: defaults.defaultRuntimeMode,
      interactionMode: "default" as const,
      createdAt,
    };
    const result = await startTurn({
      environmentId,
      input: {
        ...options,
        threadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        bootstrap: {
          createThread: { ...options, projectId, title, branch: null, worktreePath: null },
        },
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandOutcomeUnknown(result) && !isAtomCommandInterrupted(result)) return false;
      toastManager.add({
        type: "warning",
        title: gt`Check your chats before trying again. The request may have been sent.`,
      });
      return true;
    }
    await router
      .navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
      })
      .catch(() => {
        toastManager.add({ type: "error", title: gt`Chat started. Open it from Chats.` });
      });
    return true;
  };
}
