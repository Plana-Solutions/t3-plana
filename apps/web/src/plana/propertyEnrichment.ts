import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  MessageId,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  mcpAppResourceContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import type { AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { projectEnvironment } from "../state/projects";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { isManagedExecutor } from "./pageConfirmation";

const isProperty = Schema.is(Schema.Struct({ id: Schema.String, title: Schema.String }));

export function onPropertyCreated(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  appId: string,
  name: string,
  result: unknown,
) {
  if (name !== appId + ".properties.create" && name !== appId + ".cases.linkProperties") return;
  if (!result || typeof result !== "object" || !("enrichPropertyId" in result)) return;
  const id = result.enrichPropertyId;
  if (typeof id !== "string" || !/^prop_[a-f0-9]{12}$/.test(id)) return;
  const property =
    name === appId + ".properties.create"
      ? result
      : "properties" in result && Array.isArray(result.properties)
        ? result.properties.find((item: unknown) => isProperty(item) && item.id === id)
        : undefined;
  if (!isProperty(property) || property.id !== id) return;
  const settings = registry.get(serverEnvironment.settingsValueAtom(environmentId));
  const config = registry.get(environmentServerConfigsAtom).get(environmentId);
  if (!config || !isManagedExecutor(settings, config.managedPolicy)) return;
  const failed = () => toastManager.add({ type: "error", title: m(msg("Could not start thread")) });
  void launch(registry, environmentId, appId, id, property.title).then((ok) => {
    if (!ok) failed();
  }, failed);
}

async function launch(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  appId: string,
  id: string,
  title: string,
) {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
  const scratch = await runAtomCommand(
    registry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  const config = registry.get(environmentServerConfigsAtom).get(environmentId);
  if (scratch._tag !== "Success" || !config) return false;
  const projectId = scratch.value.id;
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
  const record = mcpAppResourceContextRecord(
    {
      environmentId,
      appId,
      pageTool: appId + ".show_property",
      arguments: { id },
      modelContext: { type: "property", id, name: title },
    },
    title,
  );
  const key = "property-enrichment-" + appId + "-" + id;
  const createdAt = new Date().toISOString();
  const runtimeMode = defaults.defaultRuntimeMode;
  const turn = await runAtomCommand(
    registry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        commandId: CommandId.make(key),
        threadId: ThreadId.make(key),
        createdAt,
        runtimeMode,
        interactionMode: "default",
        message: {
          messageId: MessageId.make(key),
          role: "user",
          attachments: [],
          text:
            "Run the enrich-property skill from " +
            appId +
            " for property " +
            id +
            ". " +
            formatComposerContextReference(record),
          context: { version: 1, records: [record] },
        },
        bootstrap: {
          createThread: {
            projectId,
            title: record.label,
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
          },
        },
      },
    },
    { reportFailure: false },
  );
  return turn._tag === "Success";
}
