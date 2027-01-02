import {
  CloudSpeechCredentials,
  EasDeviceHostConfig,
  type ProviderInstanceConfig,
  type ServerSettings,
  type SettingsSecretValue,
  SimlockDeviceHostConfig,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  isSecretReference,
  secretSettingsFields,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Base64Url from "effect/encoding/Base64Url";

export const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

export interface SourceControlHostSecretSlot {
  readonly kind: string;
  readonly field: string;
  readonly serverHost: string | null;
}

/** The secret store entry for one slot; names stay stable across releases. */
export function sourceControlHostSecretName(slot: SourceControlHostSecretSlot): string {
  return slotName(`source-control-${encode(slot.kind)}`)(
    slot.field,
    slot.serverHost?.trim().toLowerCase() ?? null,
  );
}

export function readSecretFieldValues(
  value: unknown,
): ReadonlyArray<readonly [serverHost: string | null, value: string]> {
  if (typeof value === "string") return [[null, value]];
  if (!Predicate.isObject(value) || isSecretReference(value)) return [];
  return Object.entries(value).flatMap(([serverHost, entry]) =>
    typeof entry === "string" ? [[serverHost.trim().toLowerCase(), entry] as const] : [],
  );
}

function writeSecretFieldValues(
  original: unknown,
  values: ReadonlyArray<readonly [serverHost: string | null, value: string]>,
): unknown {
  if (typeof original === "string") return values[0]?.[1] ?? "";
  if (isSecretReference(original)) return original;
  const sources = Predicate.isObject(original)
    ? Object.entries(original).flatMap(([serverHost, entry]) =>
        isSecretReference(entry) ? [[serverHost.trim().toLowerCase(), entry] as const] : [],
      )
    : [];
  return Object.fromEntries([
    ...sources,
    ...values.map(([serverHost, value]) => [serverHost ?? "", value] as const),
  ]);
}

const usageLimitSecretFields = secretSettingsFields(UsageLimitSourceConfig);
const textGeneratorSecretFields = secretSettingsFields(TextGeneratorConfig);
const voiceSecretFields = secretSettingsFields(CloudSpeechCredentials);
const easDeviceHostSecretFields = secretSettingsFields(EasDeviceHostConfig);
const simlockDeviceHostSecretFields = secretSettingsFields(SimlockDeviceHostConfig);
const encode = Base64Url.encode;

export interface SettingsSecret {
  readonly secretName: string;
  readonly kind: "field" | "environment";
  readonly value: string;
  readonly redacted: boolean;
  readonly sensitive: boolean;
  readonly providerInstanceId?: string;
  readonly environmentVariable?: string;
}

type SecretValue = Pick<SettingsSecret, "value" | "redacted">;
type SecretSlotName = (field: string, serverHost: string | null) => string;
type ProviderEnvironment = NonNullable<ProviderInstanceConfig["environment"]>;
type SettingsSchema = Parameters<typeof secretSettingsFields>[0];

const slotName =
  (prefix: string): SecretSlotName =>
  (field, host) =>
    `${prefix}-${encode(field)}` + (host === null ? "" : `-${encode(host)}`);

export function makeSettingsSecretMapper(
  providers: ReadonlyArray<{
    readonly driverKind: string;
    readonly settingsSchema: SettingsSchema;
  }>,
  hosts: ReadonlyArray<{ readonly kind: string; readonly settings?: SettingsSchema | undefined }>,
) {
  const providerSecretFields = new Map(
    providers.map(({ driverKind, settingsSchema }) => [
      driverKind,
      secretSettingsFields(settingsSchema),
    ]),
  );
  const sourceControlSecretFields = new Map(
    hosts.map(({ kind, settings }) => [kind, settings ? secretSettingsFields(settings) : []]),
  );

  function mapSettingsSecrets(
    settings: ServerSettings,
    map: (secret: SettingsSecret) => SecretValue,
  ): ServerSettings {
    return mapSecretFieldGroups(
      settings,
      (original, name) => {
        return writeSecretFieldValues(
          original,
          readSecretFieldValues(original).map(([serverHost, value]) => {
            const result = map({
              secretName: name(serverHost),
              kind: "field",
              value,
              redacted: value === SECRET_REDACTED,
              sensitive: true,
            });
            return [serverHost, result.redacted ? SECRET_REDACTED : result.value] as const;
          }),
        );
      },
      (instanceId, environment) =>
        environment.map((variable) => {
          const { valueRedacted: _omit, ...rest } = variable;
          // A secret reference is not itself secret; storage sees the value cleared.
          const reference = typeof variable.value === "string" ? undefined : variable.value;
          const result = map({
            secretName: `provider-env-${encode(instanceId)}-${encode(variable.name)}`,
            kind: "environment",
            value: typeof variable.value === "string" ? variable.value : "",
            redacted: reference === undefined && variable.valueRedacted === true,
            sensitive: variable.sensitive,
            providerInstanceId: instanceId,
            environmentVariable: variable.name,
          });
          if (reference !== undefined) return { ...rest, value: reference };
          return {
            ...rest,
            value: result.value,
            ...(result.redacted ? { valueRedacted: true } : {}),
          };
        }),
    );
  }

  /**
   * Maps each value a secret field holds, literal or reference, with the secret name of its slot.
   * Provider environment variables are left as they are.
   */
  function mapSettingsSecretValues(
    settings: ServerSettings,
    map: (value: SettingsSecretValue, secretName: string) => SettingsSecretValue,
  ): ServerSettings {
    const mapValue = (value: unknown, secretName: string) =>
      typeof value === "string" || isSecretReference(value) ? map(value, secretName) : value;
    return mapSecretFieldGroups(settings, (value, name) =>
      Predicate.isObject(value) && !isSecretReference(value)
        ? Rec.map(value, (entry, host) => mapValue(entry, name(host.trim().toLowerCase())))
        : mapValue(value, name(null)),
    );
  }

  function mapSecretFieldGroups(
    settings: ServerSettings,
    mapField: (value: unknown, name: (host: string | null) => string) => unknown,
    mapEnvironment: (
      instanceId: string,
      environment: ProviderEnvironment,
    ) => ProviderEnvironment = (_instanceId, environment) => environment,
  ): ServerSettings {
    function mapFields<T extends Readonly<Record<string, unknown>>>(
      fields: T,
      secretFields: ReadonlyArray<string>,
      name: SecretSlotName,
    ): T {
      const next: Record<string, unknown> = { ...fields };
      for (const field of secretFields) {
        if (field in next) next[field] = mapField(next[field], (host) => name(field, host));
      }
      return next as T;
    }
    const providerInstances = Rec.map(settings.providerInstances, (instance, id) => ({
      ...instance,
      ...(Predicate.isObject(instance.config)
        ? {
            config: mapFields(
              instance.config,
              providerSecretFields.get(instance.driver) ?? [],
              slotName(`provider-config-${encode(id)}-${encode(instance.driver)}`),
            ),
          }
        : {}),
      ...(instance.environment ? { environment: mapEnvironment(id, instance.environment) } : {}),
    }));
    const sourceControlHosts = Rec.map(settings.sourceControlHosts, (fields, kind) =>
      mapFields(fields, sourceControlSecretFields.get(kind) ?? [], (field, serverHost) =>
        sourceControlHostSecretName({ kind, field, serverHost }),
      ),
    );
    const usageLimitSources = Rec.map(settings.usageLimitSources, (source, id) => {
      const prefix = `usage-limit-source-${encode(id)}`;
      return mapFields(source, usageLimitSecretFields, (field, host) =>
        field === "managementKey" && host === null ? prefix : slotName(prefix)(field, host),
      );
    });
    const textGenerators = Rec.map(settings.textGenerators, (generator, id) =>
      mapFields(generator, textGeneratorSecretFields, slotName(`text-generator-${encode(id)}`)),
    );
    const easDeviceHosts = settings.easDeviceHosts.map((host) =>
      mapFields(host, easDeviceHostSecretFields, slotName(`device-host-${encode(host.id)}`)),
    );
    const simlockDeviceHosts = settings.simlockDeviceHosts.map((host) =>
      mapFields(
        host,
        simlockDeviceHostSecretFields,
        slotName(`simlock-device-host-${encode(host.id)}`),
      ),
    );
    return {
      ...settings,
      cloudSpeechCredentials: mapFields(
        settings.cloudSpeechCredentials,
        voiceSecretFields,
        (provider) => `voice-cloud-${provider}`,
      ),
      providerInstances,
      sourceControlHosts,
      usageLimitSources,
      textGenerators,
      easDeviceHosts,
      simlockDeviceHosts,
    };
  }

  function settingsHoldCredential(settings: ServerSettings) {
    let holdsCredential = false;
    mapSettingsSecrets(settings, (secret) => {
      if (secret.sensitive && !secret.redacted && secret.value.length > 0) holdsCredential = true;
      return secret;
    });
    return holdsCredential;
  }
  return { mapSettingsSecrets, mapSettingsSecretValues, settingsHoldCredential };
}
