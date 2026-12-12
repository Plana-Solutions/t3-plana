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
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";

import { providerClients } from "./providerClients.ts";

const SECRET_REDACTED = "••••••";

const providerSecretFields = new Map(
  providerClients.definitions.map(
    (definition) =>
      [definition.driverKind, secretSettingsFields(definition.settingsSchema)] as const,
  ),
);
const sourceControlSecretFields = new Map(
  builtInSourceControlDefinitions.definitions.map(
    (definition) =>
      [
        definition.kind as string,
        definition.settings ? secretSettingsFields(definition.settings) : [],
      ] as const,
  ),
);
const usageLimitSecretFields = secretSettingsFields(UsageLimitSourceConfig);
const textGeneratorSecretFields = secretSettingsFields(TextGeneratorConfig);
const voiceSecretFields = secretSettingsFields(CloudSpeechCredentials);
const easDeviceHostSecretFields = secretSettingsFields(EasDeviceHostConfig);
const simlockDeviceHostSecretFields = secretSettingsFields(SimlockDeviceHostConfig);

const isPlaintext = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value !== SECRET_REDACTED;

// A field holds one value, a reference, or values keyed by server host.
const holdsPlaintext = (fields: unknown, secretFields: ReadonlyArray<string>) => {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return false;
  const record = fields as Readonly<Record<string, unknown>>;
  return secretFields.some((field) => {
    const value = record[field];
    if (isSecretReference(value)) return false;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return Object.values(value).some(isPlaintext);
    }
    return isPlaintext(value);
  });
};

/**
 * Whether `settings` hold a plaintext credential: any secret field every provider and source
 * control host declares, or a sensitive provider environment variable. The server's
 * `mapSettingsSecrets` walks the same registries.
 */
function settingsHoldCredential(settings: ServerSettings): boolean {
  return (
    holdsPlaintext(settings.cloudSpeechCredentials, voiceSecretFields) ||
    Object.values(settings.usageLimitSources).some((source) =>
      holdsPlaintext(source, usageLimitSecretFields),
    ) ||
    Object.values(settings.textGenerators).some((generator) =>
      holdsPlaintext(generator, textGeneratorSecretFields),
    ) ||
    settings.easDeviceHosts.some((host) => holdsPlaintext(host, easDeviceHostSecretFields)) ||
    settings.simlockDeviceHosts.some((host) =>
      holdsPlaintext(host, simlockDeviceHostSecretFields),
    ) ||
    Object.entries(settings.sourceControlHosts).some(([kind, fields]) =>
      holdsPlaintext(fields, sourceControlSecretFields.get(kind) ?? []),
    ) ||
    Object.values(settings.providerInstances).some(
      (instance) =>
        holdsPlaintext(instance.config, providerSecretFields.get(instance.driver) ?? []) ||
        (instance.environment ?? []).some(
          (variable) =>
            variable.sensitive &&
            variable.valueRedacted !== true &&
            typeof variable.value === "string" &&
            variable.value.length > 0,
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
  if (providers === undefined) return undefined;
  for (const driver of providers.allowedDrivers ?? []) {
    if (driver !== "grok" && providerClients.get(driver) === undefined) {
      return `"${driver}" in allowedDrivers is not a known provider`;
    }
  }
  for (const [rawDriver, pin] of Object.entries(providers.instances ?? {})) {
    if (rawDriver === "grok") continue;
    const driver = ProviderDriverKind.make(rawDriver);
    const client = providerClients.get(driver);
    if (client === undefined) {
      return `"${driver}" in instances is not a known provider`;
    }
    const unsupported = PINNED_CONFIG_FIELDS.find(
      (field) => pin[field] !== undefined && !(field in client.settingsSchema.fields),
    );
    if (unsupported !== undefined) {
      return `the ${client.label} provider has no ${unsupported} setting`;
    }
    // Check case-insensitively so policies remain valid on Windows hosts as well as POSIX.
    const names = (pin.environment ?? []).map((variable) => variable.name.toUpperCase());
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
