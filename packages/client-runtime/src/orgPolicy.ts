import {
  CloudSpeechCredentials,
  EasDeviceHostConfig,
  isSecretReference,
  secretSettingsFields,
  SimlockDeviceHostConfig,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  type ManagedPolicyDocument,
  ProviderDriverKind,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  isPlainRecord,
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";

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
  isPlainRecord(fields) &&
  secretFields.some((field) => {
    const value = fields[field];
    if (isSecretReference(value)) return false;
    return isPlainRecord(value) ? Object.values(value).some(isPlaintext) : isPlaintext(value);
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

const PINNED_CONFIG_FIELDS = [
  "binaryPath",
  "launchArgs",
  "authMethod",
  "gcpProject",
  "gcpLocation",
] as const;

function providerLimitsProblem(
  providers: NonNullable<ManagedPolicyDocument["limits"]>["providers"],
): string | undefined {
  if (!providers) return undefined;
  for (const driver of providers.allowedDrivers ?? []) {
    if (driver !== "grok" && !providerClients.get(driver)) {
      return `"${driver}" in allowedDrivers is not a known provider`;
    }
  }
  for (const [rawDriver, pin] of Object.entries(providers.instances ?? {})) {
    if (rawDriver === "grok") continue;
    const driver = ProviderDriverKind.make(rawDriver);
    const client = providerClients.get(driver);
    if (!client) return `"${driver}" in instances is not a known provider`;
    const unsupported = PINNED_CONFIG_FIELDS.find(
      (f) => pin[f] !== undefined && !(f in client.settingsSchema.fields),
    );
    if (unsupported) return `the ${client.label} provider has no ${unsupported} setting`;
    const names = (pin.environment ?? []).map((v) => v.name.toUpperCase());
    if (new Set(names).size !== names.length) {
      return `instances.${driver}.environment repeats a variable`;
    }
  }
  return undefined;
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
  return providerLimitsProblem(document.limits?.providers);
}
