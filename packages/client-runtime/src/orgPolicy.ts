import {
  CloudSpeechCredentials,
  EasDeviceHostConfig,
  isSecretReference,
  secretSettingsFields,
  SimlockDeviceHostConfig,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  type ManagedPolicyDocument,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  validateProviderPins,
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import * as Predicate from "effect/Predicate";

import { providerClients } from "./providerClients.ts";

const providerSecretFields = new Map(
  providerClients.definitions.map(
    (d) => [d.driverKind, secretSettingsFields(d.settingsSchema)] as const,
  ),
);
const sourceControlSecretFields = new Map(
  builtInSourceControlDefinitions.definitions.map(
    (d) => [d.kind as string, d.settings ? secretSettingsFields(d.settings) : []] as const,
  ),
);
const usageLimitSecretFields = secretSettingsFields(UsageLimitSourceConfig);
const textGeneratorSecretFields = secretSettingsFields(TextGeneratorConfig);
const voiceSecretFields = secretSettingsFields(CloudSpeechCredentials);
const easDeviceHostSecretFields = secretSettingsFields(EasDeviceHostConfig);
const simlockDeviceHostSecretFields = secretSettingsFields(SimlockDeviceHostConfig);

const isPlaintext = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value !== "••••••";

const holdsPlaintext = (fields: unknown, secretFields: ReadonlyArray<string>) =>
  Predicate.isObject(fields) &&
  secretFields.some((field) => {
    const value = fields[field];
    if (isSecretReference(value)) return false;
    return Predicate.isObject(value) ? Object.values(value).some(isPlaintext) : isPlaintext(value);
  });

function settingsHoldCredential(settings: ServerSettings): boolean {
  return (
    holdsPlaintext(settings.cloudSpeechCredentials, voiceSecretFields) ||
    Object.values(settings.usageLimitSources).some((s) =>
      holdsPlaintext(s, usageLimitSecretFields),
    ) ||
    Object.values(settings.textGenerators).some((g) =>
      holdsPlaintext(g, textGeneratorSecretFields),
    ) ||
    settings.easDeviceHosts.some((h) => holdsPlaintext(h, easDeviceHostSecretFields)) ||
    settings.simlockDeviceHosts.some((h) => holdsPlaintext(h, simlockDeviceHostSecretFields)) ||
    Object.entries(settings.sourceControlHosts).some(([kind, fields]) =>
      holdsPlaintext(fields, sourceControlSecretFields.get(kind) ?? []),
    ) ||
    Object.values(settings.providerInstances).some(
      (instance) =>
        holdsPlaintext(instance.config, providerSecretFields.get(instance.driver) ?? []) ||
        (instance.environment ?? []).some(
          (v) =>
            v.sensitive &&
            v.valueRedacted !== true &&
            typeof v.value === "string" &&
            v.value.length > 0,
        ),
    )
  );
}

export function orgPolicyProblem(document: ManagedPolicyDocument): string | undefined {
  const server = validateManagedServerSettings(
    document.settings ?? {},
    document.limits?.maxRuntimeMode,
    { hasCredential: settingsHoldCredential },
  );
  if (server._tag === "Invalid") return server.reason;
  const client = validateManagedClientSettings(document.clientSettings ?? {});
  if (client._tag === "Invalid") return client.reason;
  const providers = document.limits?.providers;
  if (!providers) return undefined;
  // Published policies must work on Windows as well as case-sensitive hosts.
  const result = validateProviderPins(providers, providerClients, (name) => name.toUpperCase());
  return result._tag === "Invalid" ? result.reason : undefined;
}
