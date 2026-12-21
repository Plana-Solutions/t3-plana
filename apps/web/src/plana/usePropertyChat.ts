import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { wasLaunchThreadIdTaken } from "@t3tools/client-runtime/errors";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  clampManagedRuntimeMode,
  EnvironmentAuthorizationError,
  type EnvironmentId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { getAntigravitySendBlockReason } from "../components/ChatView.logic";
import { getComposerPromptInjectionState } from "../components/chat/composerProviderState";
import {
  resolveCompatibleRuntimeMode,
  runtimeModeDenial,
} from "../components/chat/runtimeModeConfig";
import { resolveComposerProviderModel } from "../components/chat/useComposerProviderModel";
import { readNewThreadDefaults } from "../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { getClientSettings, mergeEnvironmentSettings } from "../hooks/useSettings";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentScope } from "../state/session";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { onNavigationBlocked } from "../lib/navigationBlockers";
import { newMessageId, newThreadId } from "../lib/utils";
import { isProviderInstancePickerReady } from "../providerInstances";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";

declare module "@tanstack/react-router" {
  interface HistoryState {
    propertyChatId?: string;
  }
}

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export function usePropertyChat(environmentId: EnvironmentId) {
  const gt = useGT();
  const router = useRouter();
  const source = useThreadRouteTarget();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { scratchWorkspaceRootFor } = useScratchProject();
  const openScratch = useOrchestrationCommand(projectEnvironment.openScratch, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  if (!canOperate || !scratchWorkspaceRootFor(environmentId)) return null;

  return async (title: string, text: string) => {
    const failed = { error: gt`Could not start the chat.` };
    const scratch = await openScratch({ environmentId, input: {} });
    if (scratch._tag === "Failure") return failed;
    const project = scratch.value;
    const projectId = project.id;
    const {
      config,
      providers,
      defaultRuntimeMode,
      projectDefaultModelSelection,
      carryModelSelection,
    } = readNewThreadDefaults(source, scopeProjectRef(environmentId, projectId), project);
    if (!config) return failed;
    const { stickyActiveProvider, stickyModelSelectionByProvider } =
      useComposerDraftStore.getState();
    const preferred = projectDefaultModelSelection ?? carryModelSelection;
    const {
      selectedProviderEntry: entry,
      selectedModel,
      composerProviderState,
    } = resolveComposerProviderModel(
      {
        providerStatuses: resolveProvidersForCwd(providers, project.workspaceRoot),
        settings: mergeEnvironmentSettings(config.settings, getClientSettings()),
        activeProjectId: projectId,
        threadModelSelection: null,
        projectModelSelection: preferred,
        promptInjectionState: getComposerPromptInjectionState(text),
        threadStarted: false,
        candidateInstanceIds: [preferred?.instanceId],
        lockedInstanceId: null,
        lockedProvider: null,
      },
      {
        activeProvider: preferred?.instanceId ?? stickyActiveProvider,
        modelSelectionByProvider: preferred
          ? { ...stickyModelSelectionByProvider, [preferred.instanceId]: preferred }
          : stickyModelSelectionByProvider,
        modelSelectionExplicit: false,
      },
    );
    if (!entry || !selectedModel) return { error: gt`No provider available` };
    // Antigravity can send a saved model while sign-in status is still unknown.
    if (entry.driverKind === "antigravity") {
      const error = getAntigravitySendBlockReason(entry.snapshot, selectedModel);
      if (error) return { error };
    } else if (!isProviderInstancePickerReady(entry)) {
      return { error: gt`Provider for ${{ model: selectedModel }} is unavailable.` };
    }
    const compatible = resolveCompatibleRuntimeMode(
      defaultRuntimeMode,
      entry.snapshot.supportedRuntimeModes,
    );
    const runtimeMode = clampManagedRuntimeMode(
      config.managedPolicy,
      compatible.mode,
      compatible.modes,
    );
    if (!runtimeMode) {
      return { error: runtimeModeDenial(config.managedPolicy, compatible.mode) ?? failed.error };
    }
    const modelSelection = createModelSelection(
      entry.instanceId,
      selectedModel,
      composerProviderState.modelOptionsForDispatch,
    );

    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    const options = {
      modelSelection,
      runtimeMode,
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
      const error = squashAtomCommandFailure(result);
      // Launch can fail reading the projection after the server accepted the first message.
      if (isAuthorizationError(error) || wasLaunchThreadIdTaken(error)) return failed;
      toastManager.add({
        type: "warning",
        title: gt`Check your chats before trying again. The request may have been sent.`,
      });
      return "close" as const;
    }
    // A declined history push leaves TanStack's navigation promise pending.
    const blocked = Promise.withResolvers<void>();
    const unsubscribe = onNavigationBlocked(router.history, (state) => {
      if (state.propertyChatId === threadId) blocked.resolve();
    });
    try {
      const navigation = router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
        state: { propertyChatId: threadId },
      });
      await Promise.race([navigation, blocked.promise]);
    } catch {
      // The chat already exists even if routing failed.
    }
    unsubscribe();
    if (router.history.location.state.propertyChatId === threadId) return "opened" as const;
    toastManager.add({ type: "warning", title: gt`Chat started. Open it from Chats.` });
    return "close" as const;
  };
}
