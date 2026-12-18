import { CommandId, type EnvironmentId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useRef } from "react";
import { useGT, useLocale } from "gt-react";

import { useScratchProject } from "../hooks/useScratchProject";
import { newMessageId, newThreadId, randomUUID } from "../lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { folderIntake } from "./projectSidebarState";

function folderReviewPrompt(app: string, id: string, locale: string) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- agent prompt
  return `Review this folder using the property skill and ${JSON.stringify(app + ".intake.get")} (batch ${id}). Reply in the language with code ${locale}. Propose changes with sources and flag uncertainties. Wait for my approval before making changes.`;
}

export function newFolderReview() {
  return {
    id: randomUUID(),
    threadId: newThreadId(),
    commandId: CommandId.make(randomUUID()),
    messageId: newMessageId(),
    paths: new Set<string>(),
  };
}

export function useFolderReview(environmentId: EnvironmentId, app: string, orgId: string) {
  const { openScratchProject } = useScratchProject();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const launched = useRef<string | null>(null);
  const gt = useGT();
  const locale = useLocale();

  return async (batch: ReturnType<typeof newFolderReview>, signal: AbortSignal) => {
    const { id, threadId, commandId, messageId, paths } = batch;
    const acknowledge = async () =>
      (await folderIntake(appAtomRegistry, environmentId, app, "dispatched", { id }))
        ?.dispatched === true;
    if (launched.current === id) return acknowledge();
    const receipt = await folderIntake(appAtomRegistry, environmentId, app, "register", {
      id,
      orgId,
      paths: [...paths],
    });
    if (!receipt || signal.aborted) return false;
    if (receipt.dispatched) return true;
    const project = await openScratchProject(environmentId);
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    if (!project || !config || signal.aborted) return false;
    const { settings, providers } = config;
    const projectId = project.id;
    const { selection: modelSelection } = resolveNewThreadModelSelection({
      defaultSelection:
        resolveProjectSettings(settings, projectId, project).settings.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(providers, settings, projectId),
      fallbackSelection: settings.fallbackModelSelection ?? null,
      settings,
      providers,
      projectId,
      now: Date.now(),
    });
    if (!modelSelection) return false;
    const createdAt = new Date().toISOString();
    const turn = {
      threadId,
      commandId,
      modelSelection,
      createdAt,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    } as const;
    const folder = paths.values().next().value?.split("/")[0];
    const title = [gt`Review uploaded folder`, folder?.slice(0, 100)].filter(Boolean).join(" · ");
    const result = await startTurn({
      environmentId,
      input: {
        ...turn,
        message: {
          messageId,
          role: "user",
          attachments: [],
          text: folderReviewPrompt(app, id, locale),
        },
        bootstrap: {
          createThread: {
            projectId,
            title,
            modelSelection,
            createdAt,
            runtimeMode: turn.runtimeMode,
            interactionMode: turn.interactionMode,
            branch: null,
            worktreePath: null,
          },
        },
      },
    });
    if (result._tag !== "Success") return false;
    launched.current = id;
    return acknowledge();
  };
}
