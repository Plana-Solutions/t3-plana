import { SANDBOX_FILES_ROOT } from "@t3tools/shared/sandboxOutputs";
import { assessmentMessageId, municipalApp, permitDesk } from "@t3tools/shared/planaAssessment";
import * as Schema from "effect/Schema";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { waitForThreadShell } from "../state/entities";
import { CommandId, MessageId, ThreadId, type EnvironmentId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  mcpAppResourceContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";
import { toastManager } from "../components/ui/toast";
import { useScratchProject } from "../hooks/useScratchProject";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { watchAssessment } from "./municipalAssessment";
import { MunicipalIntake } from "./MunicipalIntake";
import { deskProjectsFor, projectChatTarget } from "./projectChat";
import {
  caseDisplayKey,
  caseIssueKey,
  casePageArgs,
  decodeProjectCase,
} from "./projectSidebar.logic";
import { planaCatalog } from "./projectSidebarState";
import skill from "./skills/bygglovsprovning/SKILL.md?raw";

const hasDocuments = Schema.is(
  Schema.Struct({
    documents: Schema.optional(Schema.Array(Schema.String)),
    attachments: Schema.optional(
      Schema.Array(
        Schema.Struct({ name: Schema.String, sandboxPath: Schema.optional(Schema.String) }),
      ),
    ),
  }),
);

function documentSnapshot(result: unknown) {
  if (!hasDocuments(result)) return {};
  const names = [
    ...new Set([
      ...(result.documents ?? []),
      ...(result.attachments ?? []).map((f) =>
        f.sandboxPath?.startsWith("files/")
          ? SANDBOX_FILES_ROOT + "/" + f.sandboxPath
          : (f.sandboxPath ?? f.name),
      ),
    ]),
  ];
  // The MCP context has a 16 KiB wire budget, including the skill and case reference.
  const documents: string[] = [];
  let remaining = 12000;
  for (const name of names) {
    remaining -= new TextEncoder().encode(JSON.stringify(name)).length + 1;
    if (remaining < 0) break;
    documents.push(name);
  }
  return { documents, omittedDocuments: names.length - documents.length };
}

export function useLaunchAssessment(environmentId: EnvironmentId, appId: string) {
  const gt = useGT();
  const router = useRouter();
  const { openScratchProject } = useScratchProject();
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  return async (result: unknown, id: string, reassessment: boolean) => {
    const location = router.state.location;
    const catalog = appAtomRegistry.get(planaCatalog);
    const app = catalog?.app;
    const [project] = decodeProjectCase(result);
    if (
      !project ||
      project.desk !== permitDesk ||
      appId !== municipalApp ||
      !app ||
      app.id !== appId ||
      app.showPropertyTool ||
      catalog.environmentId !== environmentId
    )
      return false;
    const target = projectChatTarget(
      environmentId,
      app,
      project,
      appAtomRegistry.get(deskProjectsFor(environmentId)),
    );
    if (!target) return false;
    const projectId =
      target.deskProject?.projectId ?? (await openScratchProject(environmentId))?.id;
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    if (!projectId || !config || appAtomRegistry.get(planaCatalog)?.app?.id !== appId) return false;
    const { settings, providers } = config;
    const defaults = resolveProjectSettings(settings, projectId).settings;
    const { selection: modelSelection } = resolveNewThreadModelSelection({
      defaultSelection:
        defaults.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(providers, settings, projectId),
      fallbackSelection: settings.fallbackModelSelection ?? null,
      providers,
      settings,
      projectId,
      now: Date.now(),
    });
    if (!modelSelection) return false;
    const args = casePageArgs(app, project.desk, project.key);
    const pageTool = app.showCaseTool;
    const url = new URL(
      router.buildLocation({
        to: "/$environmentId/pages/$pageTool",
        params: { environmentId, pageTool },
        search: { args },
      }).href,
      window.location.origin,
    ).href;
    const displayKey = caseDisplayKey(project);
    const label = reassessment ? gt`New assessment` : gt`Initial assessment`;
    const record = mcpAppResourceContextRecord(
      {
        environmentId,
        appId,
        pageTool,
        arguments: args,
        modelContext: {
          ...documentSnapshot(result),
          reassessment,
          readCase: {
            tool: appId + ".cases.get",
            arguments: { desk: project.desk, key: project.key },
          },
          skill: "bygglovsprovning",
          instructions: skill.replace(/^---[\s\S]*?\n---\s*/, "").trim(),
        },
      },
      label + " · " + displayKey,
    );
    const threadId = ThreadId.make(id);
    const createdAt = new Date().toISOString();
    const runtimeMode = defaults.defaultRuntimeMode;
    const turn = await start({
      environmentId,
      input: {
        commandId: CommandId.make("municipal-assessment-" + id),
        threadId,
        createdAt,
        runtimeMode,
        interactionMode: "default",
        message: {
          messageId: MessageId.make(assessmentMessageId(threadId)),
          role: "user",
          attachments: [],
          text: formatComposerContextReference(record),
          context: { version: 1, records: [record] },
        },
        bootstrap: {
          createThread: {
            projectId,
            title: reassessment ? label + " · " + displayKey : project.title,
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
            initialIssue: {
              ...caseIssueKey(appId, project),
              title: project.title,
              url,
              displayKey,
            },
          },
        },
      },
    });
    if (
      turn._tag === "Failure" ||
      !(await waitForThreadShell(scopeThreadRef(environmentId, threadId)))
    )
      return false;
    watchAssessment(scopeThreadRef(environmentId, threadId), project.key, () => {
      toastManager.add({
        type: "error",
        title: gt`Could not save the assessment. Reopen the chat to retry.`,
      });
    });
    if (router.state.location === location)
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId },
      });
    return true;
  };
}

export function MunicipalCaseDialog(props: ComponentProps<typeof MunicipalIntake>) {
  const gt = useGT();
  const launch = useLaunchAssessment(props.environmentId, props.app);
  const failed = () =>
    toastManager.add({
      type: "error",
      title: gt`Case created. Check whether the assessment started.`,
    });
  return (
    <MunicipalIntake
      {...props}
      onCreated={(record) => {
        if (props.app === municipalApp)
          void launch(record, props.folder.slice("Projects/".length), false).then((ok) => {
            if (!ok) failed();
          }, failed);
      }}
    />
  );
}
