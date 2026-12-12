import * as DateTime from "effect/DateTime";
import { TextGenerationError } from "@t3tools/contracts";
import { OpenClawSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { settingsSecretLiteral, type ServerProviderModel } from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import {
  buildServerProvider,
  providerModelsFromSettings,
  buildSelectOptionDescriptor,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";
import { driver as DRIVER_KIND, makeAdapter } from "./adapter.ts";
import { Gateway, rows } from "./gateway.ts";

export async function discover(
  gateway: Pick<Gateway, "connect" | "call">,
  customModels: OpenClawSettings["customModels"] = [],
) {
  const version = await gateway.connect();
  const [catalog, agents] = await Promise.all([
    gateway.call("models.list"),
    gateway.call("agents.list"),
  ]);
  const validAgents = rows(agents.agents).flatMap((a) =>
    typeof a.id === "string" && /^[a-z0-9_-]+$/i.test(a.id)
      ? [{ value: a.id.toLowerCase(), label: String(a.name || a.id) }]
      : [],
  );
  const defaultAgent =
    validAgents.find((a) => a.value === String(agents.defaultId ?? "").toLowerCase())?.value ??
    validAgents.find((a) => a.value === "main")?.value ??
    validAgents[0]?.value;
  if (!defaultAgent) throw new Error("No usable OpenClaw agents");
  const agentDescriptor = buildSelectOptionDescriptor({
    id: "agent",
    label: "Agent",
    options: validAgents.map((a) => ({ ...a, isDefault: a.value === defaultAgent })),
  });
  const models = rows(catalog.models).flatMap((m) => {
    if (typeof m.provider !== "string" || typeof m.id !== "string" || m.available === false)
      return [];
    const levels = rows(m.thinkingLevels).flatMap((t) =>
      typeof t.id === "string"
        ? [{ value: t.id, label: String(t.label || t.id), isDefault: t.id === m.thinkingDefault }]
        : [],
    );
    return [
      {
        slug: m.provider + "/" + m.id,
        name: String(m.name || m.id),
        isCustom: false,
        supportsTextGeneration: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            agentDescriptor,
            ...(levels.length
              ? [
                  buildSelectOptionDescriptor({
                    id: "thinking",
                    label: "Thinking",
                    options: levels,
                  }),
                ]
              : []),
          ],
        }),
      },
    ];
  });
  return {
    version,
    defaultAgent,
    models: providerModelsFromSettings(
      models,
      customModels,
      createModelCapabilities({ optionDescriptors: [agentDescriptor] }),
    ),
  };
}
const decodeOpenClawSettings = Schema.decodeSync(OpenClawSettings);
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "OpenClaw does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type OpenClawDriverEnv = IdAllocatorV2 | ProviderHost.ProviderHost;

export const OpenClawDriver: ProviderDriver<OpenClawSettings, OpenClawDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "OpenClaw",
    supportsMultipleInstances: true,
  },
  configSchema: OpenClawSettings,
  defaultConfig: (): OpenClawSettings => decodeOpenClawSettings({}),
  create: Effect.fn("OpenClawDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    config,
  }) {
    const ids = yield* IdAllocatorV2;
    const host = yield* ProviderHost.ProviderHost;
    const token = settingsSecretLiteral(config.token);
    let defaultAgent: string | undefined;
    const gateway = new Gateway(config.gatewayUrl, token);
    yield* Effect.addFinalizer(() => Effect.sync(() => gateway.close()));
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
    } satisfies OpenClawSettings;
    const build = (probe: ProviderProbeResult, models: ReadonlyArray<ServerProviderModel> = []) =>
      stampIdentity({
        supportsTextGeneration: false,
        ...buildServerProvider({
          driver: DRIVER_KIND,
          presentation: {
            displayName: "OpenClaw",
            showInteractionModeToggle: false,
            supportsConversationRollback: false,
            reportsContextWindow: false,
            supportedRuntimeModes: ["full-access"],
          },
          enabled,
          checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          models,
          probe,
        }),
      });
    const initial = () =>
      build({
        installed: enabled,
        version: null,
        status: "warning",
        auth: { status: !config.gatewayUrl || !token ? "unauthenticated" : "unknown" },
        message: !enabled
          ? "OpenClaw is disabled."
          : !config.gatewayUrl || !token
            ? "Configure the Gateway URL and token."
            : "Checking OpenClaw Gateway...",
      });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OpenClawSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: () => Effect.sync(initial),
      checkProvider:
        !enabled || !config.gatewayUrl || !token
          ? Effect.sync(initial)
          : Effect.tryPromise({
              try: async () => {
                const {
                  version,
                  models,
                  defaultAgent: current,
                } = await discover(gateway, config.customModels);
                defaultAgent = current;
                return build(
                  {
                    installed: true,
                    version: version || null,
                    status: models.length ? "ready" : "warning",
                    auth: { status: "authenticated" },
                    message: models.length
                      ? "Agents run in the Gateway workspace with OpenClaw permissions."
                      : "No available Gateway models.",
                  },
                  models,
                );
              },
              catch: () => false,
            }).pipe(
              Effect.catch(() =>
                Effect.sync(() =>
                  build({
                    installed: true,
                    version: null,
                    status: "error",
                    auth: { status: "unknown" },
                    message: "Cannot query OpenClaw. Check the URL, token and Gateway permissions.",
                  }),
                ),
              ),
            ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build OpenClaw snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = makeAdapter(
      instanceId,
      gateway,
      ids,
      host.resolveAttachmentPath,
      async () => {
        if (!enabled || !config.gatewayUrl || !token)
          throw new Error("Configure the OpenClaw Gateway");
        return (defaultAgent ??= (await discover(gateway)).defaultAgent);
      },
    );
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
