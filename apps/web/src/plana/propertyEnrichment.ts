import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  clampManagedRuntimeMode,
  CommandId,
  isManagedDriverAllowed,
  isRuntimeModeAbove,
  MessageId,
  ThreadId,
  type EnvironmentId,
  type McpAppResourceContextRecord,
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
import { createElement } from "react";
import { resolveCompatibleRuntimeMode } from "../components/chat/runtimeModeConfig";
import { ThreadContextChip } from "../components/ThreadContextChip";
import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import {
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";
import { projectEnvironment } from "../state/projects";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { isManagedExecutor } from "./pageConfirmation";
import { PropertyRef, type PropertyApp, type PropertySelection } from "./projectSidebar.logic";

const isProperty = Schema.is(PropertyRef);

export function propertyReference(
  {
    environmentId,
    app,
  }: { environmentId: EnvironmentId; app: Pick<PropertyApp, "id" | "showPropertyTool"> },
  property: PropertySelection,
) {
  if (!app.showPropertyTool) throw new Error("Missing property page");
  return mcpAppResourceContextRecord(
    {
      environmentId,
      appId: app.id,
      pageTool: app.showPropertyTool,
      arguments: { id: property.id },
      ...(property.modelContext ? { modelContext: property.modelContext } : {}),
    },
    property.title,
  );
}

// Only creator-side write results from the managed app may request this skill.
function enrichmentTarget(appId: string, name: string, result: unknown) {
  const created = name === appId + ".properties.create";
  if (!created && name !== appId + ".cases.linkProperties") return;
  if (!result || typeof result !== "object" || !("enrichPropertyId" in result)) return;
  const id = result.enrichPropertyId;
  if (typeof id !== "string" || !/^prop_[a-f0-9]{12}$/.test(id)) return;
  const property = created
    ? result
    : "properties" in result && Array.isArray(result.properties)
      ? result.properties.find((item: unknown) => isProperty(item) && item.id === id)
      : undefined;
  if (!isProperty(property) || property.id !== id) return;
  return property;
}

export async function onPropertyCreated(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  appId: string,
  name: string,
  result: unknown,
) {
  const property = enrichmentTarget(appId, name, result);
  if (!property) return;
  const config = registry.get(environmentServerConfigsAtom).get(environmentId);
  if (!config || !isManagedExecutor(config.settings, config.managedPolicy)) return;
  const { id, title } = property;
  const record = propertyReference(
    { environmentId, app: { id: appId, showPropertyTool: appId + ".show_property" } },
    { ...property, modelContext: property.modelContext ?? { type: "property", id, name: title } },
  );
  const ok = await launch(
    registry,
    record,
    "property-enrichment-" + appId + "-" + id,
    "Run the enrich-property skill from " + appId + " for property " + id + ".",
  ).catch(() => false);
  if (!ok) toastManager.add({ type: "error", title: m(msg("Could not start thread")) });
}

async function launch(
  registry: AtomRegistry.AtomRegistry,
  record: McpAppResourceContextRecord,
  key: string,
  prompt: string,
) {
  const { environmentId } = record;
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
  const { settings, managedPolicy } = config;
  const defaults = resolveProjectSettings(settings, projectId).settings;
  const providers = providerInstanceEntriesFor(config.providers, settings, projectId)
    .filter(
      (entry) =>
        isManagedDriverAllowed(managedPolicy, entry.driverKind) &&
        entry.snapshot.enabled &&
        entry.installed &&
        entry.snapshot.auth.status !== "unauthenticated" &&
        isProviderInstancePickerReady(entry),
    )
    .map((entry) => entry.snapshot);
  const preferred = defaults.defaultModelSelection;
  const { selection: modelSelection } = resolveNewThreadModelSelection({
    defaultSelection:
      preferred && providers.some((p) => p.instanceId === preferred.instanceId)
        ? preferred
        : resolveProjectDefaultProviderModelSelection(providers, settings, projectId),
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId,
    now: Date.now(),
  });
  if (!modelSelection) return false;
  const provider = providers.find((p) => p.instanceId === modelSelection.instanceId);
  if (!provider) return false;
  const { mode, modes } = resolveCompatibleRuntimeMode(
    defaults.defaultRuntimeMode,
    provider.supportedRuntimeModes,
  );
  const runtimeMode = clampManagedRuntimeMode(managedPolicy, mode, modes);
  if (!runtimeMode || isRuntimeModeAbove(runtimeMode, defaults.defaultRuntimeMode)) return false;
  const createdAt = new Date().toISOString();
  const threadId = ThreadId.make(key);
  const turn = await runAtomCommand(
    registry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        commandId: CommandId.make(key),
        threadId,
        createdAt,
        runtimeMode,
        interactionMode: "default",
        message: {
          messageId: MessageId.make(key),
          role: "user",
          attachments: [],
          text: prompt + " " + formatComposerContextReference(record),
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
  if (turn._tag !== "Success") return false;
  if (runtimeMode !== "full-access") {
    toastManager.add({
      type: "info",
      title: m(msg("Open thread")),
      description: createElement(ThreadContextChip, {
        record: { environmentId, threadId, title: record.label },
        projectId,
      }),
    });
  }
  return true;
}
