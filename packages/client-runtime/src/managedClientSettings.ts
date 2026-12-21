import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  isManagedClientSettingPath,
  type ClientSettings,
  type ClientSettingsPatch,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { setNestedPath } from "@t3tools/shared/managedPolicySettings";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const encodeClientSettingsSync = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);

export function applyManagedClientSettings({
  persisted,
  persistedKeys,
  policy,
}: {
  readonly persisted: ClientSettings;
  readonly persistedKeys?: ReadonlySet<string> | undefined;
  readonly policy: Pick<ManagedPolicySummary, "clientSettings"> | undefined;
}): ClientSettings {
  const managedEntries = policy?.clientSettings;
  if (!managedEntries || Object.keys(managedEntries).length === 0) return persisted;

  const builtInEncoded: unknown = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  let currentEncoded: unknown = encodeClientSettingsSync(persisted);
  let currentDecoded: ClientSettings = persisted;
  let changed = false;

  type Overlay = {
    readonly segments: ReadonlyArray<string>;
    readonly value: unknown;
    readonly locked: boolean;
  };
  const groups = new Map<string, Array<Overlay>>();
  const addOverlay = (path: string, value: unknown, locked: boolean) => {
    const segments = path.split(".");
    const head = segments[0];
    if (head !== undefined)
      groups.set(head, [...(groups.get(head) ?? []), { segments, value, locked }]);
  };

  for (const [path, s] of Object.entries(managedEntries)) {
    const head = path.split(".")[0];
    if (
      !s.locked &&
      !(persistedKeys?.has(path) || (head !== undefined && persistedKeys?.has(head)))
    ) {
      addOverlay(path, s.value, false);
    }
  }
  for (const [path, s] of Object.entries(managedEntries)) {
    if (s.locked) addOverlay(path, s.value, true);
  }

  const tryApply = (base: unknown, entries: ReadonlyArray<Overlay>) => {
    const candidate = entries.reduce<unknown>(
      (t, e) => setNestedPath(t, e.segments, e.value),
      base,
    );
    const decoded = decodeClientSettingsExit(candidate);
    if (!Exit.isSuccess(decoded)) return false;
    currentEncoded = candidate;
    currentDecoded = decoded.value;
    changed = true;
    return true;
  };

  for (const [head, entries] of groups) {
    if (tryApply(currentEncoded, entries)) continue;
    const locked = entries.filter((e) => e.locked);
    if (locked.length === 0) continue;
    const resetBase = Predicate.isObject(builtInEncoded)
      ? setNestedPath(currentEncoded, [head], builtInEncoded[head])
      : undefined;
    if (resetBase !== undefined && tryApply(resetBase, entries)) continue;
    if (
      locked.length < entries.length &&
      !tryApply(currentEncoded, locked) &&
      resetBase !== undefined
    ) {
      tryApply(resetBase, locked);
    }
  }
  return changed ? currentDecoded : persisted;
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
