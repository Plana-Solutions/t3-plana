import { secretSettingsFields, type ManagedPolicyDocument } from "@t3tools/contracts";
import { makeSettingsSecretMapper } from "@t3tools/shared/settingsSecrets";
import {
  validateProviderPins,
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
const { settingsHoldCredential } = makeSettingsSecretMapper(
  providerSecretFields,
  sourceControlSecretFields,
);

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
