import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  isManagedClientSettingPath,
  type ClientSettings,
  type ClientSettingsPatch,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import {
  applyManagedEntries,
  managedEntries,
  setNestedPath,
} from "@t3tools/shared/managedPolicySettings";
import * as Arr from "effect/Array";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

const encodeClientSettingsSync = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);
const builtInEncoded: Readonly<Record<string, unknown>> =
  encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);

export function applyManagedClientSettings({
  persisted,
  persistedKeys,
  policy,
}: {
  readonly persisted: ClientSettings;
  readonly persistedKeys?: ReadonlySet<string> | undefined;
  readonly policy: Pick<ManagedPolicySummary, "clientSettings"> | undefined;
}): ClientSettings {
  if (!policy?.clientSettings) return persisted;
  const entries = managedEntries(policy.clientSettings);
  const overlays = [
    ...entries.filter(
      ({ locked, path, segments }) =>
        !locked && !persistedKeys?.has(path) && !persistedKeys?.has(segments[0]!),
    ),
    ...entries.filter((entry) => entry.locked),
  ];
  if (!overlays.length) return persisted;

  let currentEncoded: unknown = encodeClientSettingsSync(persisted);
  let currentDecoded = persisted;
  const tryApply = (base: unknown, entries: typeof overlays) => {
    const candidate = applyManagedEntries(base, entries);
    const decoded = decodeClientSettingsExit(candidate);
    if (!Exit.isSuccess(decoded)) return false;
    currentEncoded = candidate;
    currentDecoded = decoded.value;
    return true;
  };

  // Only a conflict with persisted siblings needs independent recovery by setting.
  if (tryApply(currentEncoded, overlays)) return currentDecoded;
  for (const [head, entries] of Object.entries(Arr.groupBy(overlays, (e) => e.segments[0]!))) {
    if (tryApply(currentEncoded, entries)) continue;
    const locked = entries.filter((e) => e.locked);
    if (locked.length === 0) continue;
    const resetBase = setNestedPath(currentEncoded, [head], builtInEncoded[head]);
    if (tryApply(resetBase, entries)) continue;
    if (locked.length < entries.length && !tryApply(currentEncoded, locked)) {
      tryApply(resetBase, locked);
    }
  }
  return currentDecoded;
}

export function filterUnlockedClientSettingsPatch(
  patch: ClientSettingsPatch,
  policy: ManagedPolicySummary | undefined,
): ClientSettingsPatch {
  if (!policy?.clientSettings) return patch;
  return Object.fromEntries(
    Object.entries(patch).filter(([key]) => !isManagedClientSettingPath(policy, key)),
  ) as ClientSettingsPatch;
}
