import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  isRuntimeModeAbove,
  ServerSettings,
  type ManagedPolicySetting,
  type ManagedProviderInstance,
  type ManagedProviderLimits,
  ProviderDriverKind,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

const encodeClientSettingsSync = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);
const encodeServerSettingsSync = Schema.encodeSync(ServerSettings);
const decodeServerSettingsExit = Schema.decodeUnknownExit(ServerSettings);

export const UNMANAGEABLE_SERVER_SETTING_KEYS: ReadonlySet<string> = new Set([
  "projectSettingsOverrides",
  "projectAgentBrowserAccessOverrides",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
]);

export const ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS: ReadonlySet<string> = new Set([
  "observability",
]);

export const DERIVED_SERVER_SETTING_KEYS: ReadonlyMap<string, string> = new Map([
  ["compactIdleThreads", "idleCompaction"],
]);

const OVERRIDDEN_BY_SERVER_SETTING_KEYS: ReadonlyArray<readonly [overridden: string, by: string]> =
  [["storageCleanup.worktree", "worktreeCleanup"]];

export interface ValidatedManagedSettingEntry {
  readonly path: string;
  readonly segments: ReadonlyArray<string>;
  readonly value: unknown;
}

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const getNestedPath = (tree: unknown, segments: ReadonlyArray<string>): unknown => {
  let current = tree;
  for (const segment of segments) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
};

export const setNestedPath = (
  tree: unknown,
  segments: ReadonlyArray<string>,
  value: unknown,
): unknown => {
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  const record = isPlainRecord(tree) ? tree : {};
  if (value === undefined && rest.length === 0) {
    const { [head]: _removed, ...remaining } = record;
    return remaining;
  }
  return { ...record, [head]: setNestedPath(record[head], rest, value) };
};

const addsNestedKeys = (existing: unknown, value: unknown): boolean =>
  isPlainRecord(existing) &&
  isPlainRecord(value) &&
  Object.entries(value).some(([k, child]) =>
    Object.hasOwn(existing, k) ? addsNestedKeys(existing[k], child) : true,
  );

export const jsonValuesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => jsonValuesEqual(item, right[i]));
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left).filter((k) => left[k] !== undefined);
  const rightKeys = Object.keys(right).filter((k) => right[k] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((k) => Object.hasOwn(right, k) && jsonValuesEqual(left[k], right[k]))
  );
};

const applyEntries = (
  builtIn: unknown,
  entries: ReadonlyArray<{ readonly segments: ReadonlyArray<string>; readonly value: unknown }>,
) => entries.reduce<unknown>((tree, e) => setNestedPath(tree, e.segments, e.value), builtIn);

const firstLostEntry = <
  T extends { readonly segments: ReadonlyArray<string>; readonly value: unknown },
>(
  entries: ReadonlyArray<T>,
  roundTrip: unknown,
) => entries.find((e) => !jsonValuesEqual(getNestedPath(roundTrip, e.segments), e.value));

export function validateManagedServerSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
  maxRuntimeMode: RuntimeMode | undefined,
  options: { readonly hasCredential: (decoded: ServerSettings) => boolean },
):
  | {
      readonly _tag: "Valid";
      readonly defaults: ReadonlyArray<ValidatedManagedSettingEntry>;
      readonly locks: ReadonlyArray<ValidatedManagedSettingEntry>;
      readonly decoded: ServerSettings;
      readonly builtIn: unknown;
    }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  const defaults: Array<ValidatedManagedSettingEntry> = [];
  const locks: Array<ValidatedManagedSettingEntry> = [];

  for (const [path, setting] of Object.entries(settings)) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((s) => s.length === 0)) {
      return { _tag: "Invalid", reason: `"${path}" is not a settings path` };
    }
    if (!Object.hasOwn(ServerSettings.fields, head) || UNMANAGEABLE_SERVER_SETTING_KEYS.has(head)) {
      return { _tag: "Invalid", reason: `"${path}" is not a setting this version can manage` };
    }
    if (ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS.has(head)) {
      return {
        _tag: "Invalid",
        reason: `"${path}" is resolved at startup from each user's environment, settings file and desktop bootstrap input, which a policy cannot override`,
      };
    }
    const source = DERIVED_SERVER_SETTING_KEYS.get(head);
    if (source !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"${head}" follows "${source}"; manage "${source}" instead`,
      };
    }
    (setting.locked ? locks : defaults).push({ path, segments, value: setting.value });
  }

  for (const lock of locks) {
    const unheld = OVERRIDDEN_BY_SERVER_SETTING_KEYS.find(
      ([overridden, by]) =>
        (lock.path.startsWith(overridden) || overridden.startsWith(`${lock.path}.`)) &&
        !locks.some((o) => o.path === by),
    );
    if (unheld) {
      return {
        _tag: "Invalid",
        reason: `"${lock.path}" can be overridden by "${unheld[1]}"; lock "${unheld[1]}" too`,
      };
    }
    const [head, instanceId] = lock.segments;
    if (head === "providerInstances" && instanceId !== undefined && lock.segments.length > 2) {
      return {
        _tag: "Invalid",
        reason: `"${lock.path}" is one field of a provider instance whose fields override each other; lock "providerInstances.${instanceId}" as a whole, or pin fields with limits.providers.instances`,
      };
    }
  }

  const builtIn = encodeServerSettingsSync(DEFAULT_SERVER_SETTINGS);
  const all = [...defaults, ...locks];
  if (all.length === 0) {
    return { _tag: "Valid", defaults, locks, decoded: DEFAULT_SERVER_SETTINGS, builtIn };
  }

  const insideNullable = all.find((entry) =>
    entry.segments
      .slice(0, -1)
      .some((_, i) =>
        Exit.isSuccess(
          decodeServerSettingsExit(setNestedPath(builtIn, entry.segments.slice(0, i + 1), null)),
        ),
      ),
  );
  if (insideNullable) {
    return {
      _tag: "Invalid",
      reason: `"${insideNullable.path}" is inside a setting that can be empty; manage "${insideNullable.segments[0]}" as a whole`,
    };
  }

  const decoded = decodeServerSettingsExit(applyEntries(builtIn, all));
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed setting has a value of the wrong type" };
  }
  const lost = firstLostEntry(all, encodeServerSettingsSync(decoded.value));
  if (lost) {
    return {
      _tag: "Invalid",
      reason: `"${lost.path}" is not a setting this version can manage, or its value is invalid`,
    };
  }
  if (options.hasCredential(decoded.value)) {
    return {
      _tag: "Invalid",
      reason:
        "a managed setting holds a credential, which every user can read in the policy; deploy credentials another way",
    };
  }
  const addsEntry = defaults.find((entry) => {
    const existing = getNestedPath(builtIn, entry.segments);
    return existing === undefined
      ? entry.segments.length > 1
      : addsNestedKeys(existing, entry.value);
  });
  if (addsEntry) {
    return {
      _tag: "Invalid",
      reason: `"${addsEntry.path}" adds entries users could not remove; lock it instead`,
    };
  }
  if (
    all.some((e) => e.path === "defaultRuntimeMode") &&
    isRuntimeModeAbove(decoded.value.defaultRuntimeMode, maxRuntimeMode)
  ) {
    return { _tag: "Invalid", reason: `"defaultRuntimeMode" is above "limits.maxRuntimeMode"` };
  }
  return { _tag: "Valid", defaults, locks, decoded: decoded.value, builtIn };
}

export function validateManagedClientSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
): { readonly _tag: "Valid" } | { readonly _tag: "Invalid"; readonly reason: string } {
  const entries = Object.entries(settings);
  if (entries.length === 0) return { _tag: "Valid" };

  const parsed: Array<ValidatedManagedSettingEntry & { readonly locked: boolean }> = [];
  for (const [path, setting] of entries) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((s) => s.length === 0)) {
      return { _tag: "Invalid", reason: `"clientSettings.${path}" is not a settings path` };
    }
    if (!Object.hasOwn(ClientSettingsSchema.fields, head)) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${path}" is not a client setting this version can manage`,
      };
    }
    parsed.push({ path, segments, value: setting.value, locked: setting.locked });
  }

  const builtIn = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  const decoded = decodeClientSettingsExit(applyEntries(builtIn, parsed));
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed client setting has a value of the wrong type" };
  }
  const lost = firstLostEntry(parsed, encodeClientSettingsSync(decoded.value));
  if (lost) {
    return {
      _tag: "Invalid",
      reason: `"clientSettings.${lost.path}" is not a client setting this version can manage, or its value is invalid`,
    };
  }
  const lockedByHead = new Map<string, typeof parsed>();
  for (const entry of parsed) {
    const head = entry.segments[0];
    if (entry.locked && head !== undefined) {
      lockedByHead.set(head, [...(lockedByHead.get(head) ?? []), entry]);
    }
  }
  for (const [head, group] of lockedByHead) {
    if (!group.some((e) => e.segments.length > 1)) continue;
    const lockedDecoded = decodeClientSettingsExit(applyEntries(builtIn, group));
    if (
      Exit.isFailure(lockedDecoded) ||
      firstLostEntry(group, encodeClientSettingsSync(lockedDecoded.value))
    ) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${head}" locks nested fields that depend on unlocked siblings; lock the required fields or "${head}" as a whole`,
      };
    }
  }
  return { _tag: "Valid" };
}

const PINNED_CONFIG_FIELDS = [
  "binaryPath",
  "launchArgs",
  "lockedModel",
  "authMethod",
  "gcpProject",
  "gcpLocation",
] as const;
export type PinnedConfigField = (typeof PINNED_CONFIG_FIELDS)[number];

export const pinnedFields = (pin: ManagedProviderInstance): ReadonlyArray<PinnedConfigField> =>
  PINNED_CONFIG_FIELDS.filter((field) => pin[field] !== undefined);

export function validateProviderPins(
  limits: ManagedProviderLimits,
  registry: {
    get(
      driver: ProviderDriverKind,
    ): { readonly label: string; readonly settingsSchema: { readonly fields: object } } | undefined;
  },
  variableKey: (name: string) => string,
):
  | {
      readonly _tag: "Valid";
      readonly pins: ReadonlyMap<ProviderDriverKind, ManagedProviderInstance>;
    }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  for (const driver of limits.allowedDrivers ?? []) {
    if (driver !== "grok" && !registry.get(driver)) {
      return { _tag: "Invalid", reason: `"${driver}" in allowedDrivers is not a known provider` };
    }
  }
  const pins = new Map<ProviderDriverKind, ManagedProviderInstance>();
  for (const [rawDriver, pin] of Object.entries(limits.instances ?? {})) {
    // A policy from before the ACP driver was retired must still enforce its allowlist.
    if (rawDriver === "grok") continue;
    const driver = ProviderDriverKind.make(rawDriver);
    const known = registry.get(driver);
    if (known === undefined) {
      return { _tag: "Invalid", reason: `"${driver}" in instances is not a known provider` };
    }
    const unsupported = pinnedFields(pin).find(
      (field) => !Object.hasOwn(known.settingsSchema.fields, field),
    );
    if (unsupported !== undefined) {
      return {
        _tag: "Invalid",
        reason: `the ${known.label} provider has no ${unsupported} setting`,
      };
    }
    if (pin.lockedModel !== undefined && !pin.locked) {
      return {
        _tag: "Invalid",
        reason: `instances.${driver}.lockedModel requires locked: true`,
      };
    }
    const names = (pin.environment ?? []).map((variable) => variableKey(variable.name));
    if (new Set(names).size !== names.length) {
      return { _tag: "Invalid", reason: `instances.${driver}.environment repeats a variable` };
    }
    pins.set(driver, pin);
  }

  return { _tag: "Valid", pins };
}
