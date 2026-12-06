import {
  AntigravitySettings,
  ClaudeSettings,
  ClientSettingsSchema,
  CloudSpeechCredentials,
  CodexSettings,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DERIVED_SERVER_SETTING_KEYS,
  EasDeviceHostConfig,
  ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS,
  isManagedClientSettingPath,
  isRuntimeModeAbove,
  isSecretReference,
  type ManagedPolicySetting,
  type ManagedPolicySummary,
  PLANA_DEFAULT_CLIENT_SETTINGS,
  type RuntimeMode,
  secretSettingsFields,
  ServerSettings,
  SimlockDeviceHostConfig,
  TextGeneratorConfig,
  type UiShell,
  UNMANAGEABLE_SERVER_SETTING_KEYS,
  UsageLimitSourceConfig,
  type ValidatedManagedSettingEntry,
  WorkspaceMcpSettings,
  type ClientSettings,
  ClientSettingsPatch,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export { PLANA_DEFAULT_CLIENT_SETTINGS };
export type { ValidatedManagedSettingEntry };

export type PolicySettingSegments = ReadonlyArray<string>;

const encodeClientSettingsSync = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);
const encodeServerSettingsSync = Schema.encodeSync(ServerSettings);
const decodeServerSettingsExit = Schema.decodeUnknownExit(ServerSettings);

/** Settings another key overrides when set; locking the first requires locking the second. */
const OVERRIDDEN_BY_SERVER_SETTING_KEYS: ReadonlyArray<readonly [overridden: string, by: string]> =
  [["storageCleanup.worktree", "worktreeCleanup"]];

const BUILTIN_PROVIDER_SECRET_FIELDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["codex", secretSettingsFields(CodexSettings)],
  ["claudeAgent", secretSettingsFields(ClaudeSettings)],
  ["antigravity", secretSettingsFields(AntigravitySettings)],
  ["opencode", ["serverPassword"]],
]);
const SOURCE_CONTROL_HOST_SECRET_FIELD_NAMES: ReadonlyArray<string> = [
  "tokens",
  "signIns",
  "token",
  "accessToken",
  "apiToken",
];
const USAGE_LIMIT_SECRET_FIELDS = secretSettingsFields(UsageLimitSourceConfig);
const TEXT_GENERATOR_SECRET_FIELDS = secretSettingsFields(TextGeneratorConfig);
const VOICE_SECRET_FIELDS = secretSettingsFields(CloudSpeechCredentials);
const EAS_DEVICE_HOST_SECRET_FIELDS = secretSettingsFields(EasDeviceHostConfig);
const SIMLOCK_DEVICE_HOST_SECRET_FIELDS = secretSettingsFields(SimlockDeviceHostConfig);
const WORKSPACE_MCP_SECRET_FIELDS = secretSettingsFields(WorkspaceMcpSettings);
const SETTINGS_SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

export function getManagedSettingPath(tree: unknown, segments: PolicySettingSegments): unknown {
  let current = tree;
  for (const segment of segments) {
    if (!Predicate.isObject(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

export function setManagedSettingPath(
  tree: unknown,
  segments: PolicySettingSegments,
  value: unknown,
): unknown {
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  const record = Predicate.isObject(tree) ? tree : {};
  if (value === undefined && rest.length === 0) {
    const { [head]: _removed, ...remaining } = record;
    return remaining;
  }
  return { ...record, [head]: setManagedSettingPath(record[head], rest, value) };
}

/** Fills keys `target` lacks from `defaults`, recursing into objects both sides hold. */
export function fillMissingManagedDefaults(target: unknown, defaults: unknown): unknown {
  if (!Predicate.isObject(target) || !Predicate.isObject(defaults)) return target;
  const next: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(defaults)) {
    next[key] = key in target ? fillMissingManagedDefaults(target[key], value) : value;
  }
  return next;
}

export function managedSettingValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => managedSettingValuesEqual(item, right[index]))
    );
  }
  if (!Predicate.isObject(left) || !Predicate.isObject(right)) return false;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) => Object.hasOwn(right, key) && managedSettingValuesEqual(left[key], right[key]),
    )
  );
}

const addsNestedKeys = (existing: unknown, value: unknown): boolean =>
  Predicate.isObject(existing) &&
  Predicate.isObject(value) &&
  Object.entries(value).some(([key, child]) =>
    Object.hasOwn(existing, key) ? addsNestedKeys(existing[key], child) : true,
  );

const hasPlaintextSecretValue = (value: unknown): boolean => {
  if (typeof value === "string") return value.length > 0 && value !== SETTINGS_SECRET_REDACTED;
  if (isSecretReference(value) || !Predicate.isObject(value)) return false;
  return Object.values(value).some(
    (entry) => typeof entry === "string" && entry.length > 0 && entry !== SETTINGS_SECRET_REDACTED,
  );
};

const hasPlaintextSecretField = (fields: unknown, secretFields: ReadonlyArray<string>): boolean => {
  if (!Predicate.isObject(fields)) return false;
  return secretFields.some(
    (field) => Object.hasOwn(fields, field) && hasPlaintextSecretValue(fields[field]),
  );
};

const hasContractsServerSettingsCredential = (settings: ServerSettings): boolean => {
  if (hasPlaintextSecretField(settings.cloudSpeechCredentials, VOICE_SECRET_FIELDS)) return true;
  if (hasPlaintextSecretField(settings.workspaceMcp, WORKSPACE_MCP_SECRET_FIELDS)) return true;
  if (
    Object.values(settings.usageLimitSources).some((source) =>
      hasPlaintextSecretField(source, USAGE_LIMIT_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    Object.values(settings.textGenerators).some((generator) =>
      hasPlaintextSecretField(generator, TEXT_GENERATOR_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    settings.easDeviceHosts.some((host) =>
      hasPlaintextSecretField(host, EAS_DEVICE_HOST_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    settings.simlockDeviceHosts.some((host) =>
      hasPlaintextSecretField(host, SIMLOCK_DEVICE_HOST_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    Object.values(settings.sourceControlHosts).some((fields) =>
      hasPlaintextSecretField(fields, SOURCE_CONTROL_HOST_SECRET_FIELD_NAMES),
    )
  ) {
    return true;
  }
  for (const instance of Object.values(settings.providerInstances)) {
    const providerFields = BUILTIN_PROVIDER_SECRET_FIELDS.get(instance.driver) ?? [];
    if (hasPlaintextSecretField(instance.config, providerFields)) return true;
    if (
      instance.environment?.some(
        (variable) =>
          variable.sensitive &&
          variable.valueRedacted !== true &&
          typeof variable.value === "string" &&
          variable.value.length > 0,
      )
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Shared server-settings policy validator used by both managed hosts and the cloud control plane.
 * Enforces manageability, override pairs, nullable parents, round-trip types, credential hygiene,
 * record-adding defaults, and runtime-mode ceiling constraints.
 */
export function validateManagedServerSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
  maxRuntimeMode?: RuntimeMode | undefined,
  options?: {
    readonly hasCredential?: (decoded: ServerSettings) => boolean;
  },
):
  | {
      readonly _tag: "Valid";
      readonly entries: Readonly<Record<string, ManagedPolicySetting>>;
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
    if (head === undefined || segments.some((segment) => segment.length === 0)) {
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
        !locks.some((other) => other.path === by),
    );
    if (unheld !== undefined) {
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
    return {
      _tag: "Valid",
      entries: settings,
      defaults,
      locks,
      decoded: DEFAULT_SERVER_SETTINGS,
      builtIn,
    };
  }

  const insideNullable = all.find((entry) =>
    entry.segments
      .slice(0, -1)
      .some((_, index) =>
        Exit.isSuccess(
          decodeServerSettingsExit(
            setManagedSettingPath(builtIn, entry.segments.slice(0, index + 1), null),
          ),
        ),
      ),
  );
  if (insideNullable !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${insideNullable.path}" is inside a setting that can be empty; manage "${insideNullable.segments[0]}" as a whole`,
    };
  }

  const applied = all.reduce<unknown>(
    (tree, entry) => setManagedSettingPath(tree, entry.segments, entry.value),
    builtIn,
  );
  const decoded = decodeServerSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed setting has a value of the wrong type" };
  }
  const roundTrip = encodeServerSettingsSync(decoded.value);
  const lost = all.find(
    (entry) =>
      !managedSettingValuesEqual(getManagedSettingPath(roundTrip, entry.segments), entry.value),
  );
  if (lost !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${lost.path}" is not a setting this version can manage, or its value is invalid`,
    };
  }
  if (
    hasContractsServerSettingsCredential(decoded.value) ||
    options?.hasCredential?.(decoded.value) === true
  ) {
    return {
      _tag: "Invalid",
      reason:
        "a managed setting holds a credential, which every user can read in the policy; deploy credentials another way",
    };
  }
  const addsEntry = defaults.find((entry) => {
    const existing = getManagedSettingPath(builtIn, entry.segments);
    return existing === undefined
      ? entry.segments.length > 1
      : addsNestedKeys(existing, entry.value);
  });
  if (addsEntry !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${addsEntry.path}" adds entries users could not remove; lock it instead`,
    };
  }
  if (
    all.some((entry) => entry.path === "defaultRuntimeMode") &&
    isRuntimeModeAbove(decoded.value.defaultRuntimeMode, maxRuntimeMode)
  ) {
    return {
      _tag: "Invalid",
      reason: `"defaultRuntimeMode" is above "limits.maxRuntimeMode"`,
    };
  }
  return {
    _tag: "Valid",
    entries: settings,
    defaults,
    locks,
    decoded: decoded.value,
    builtIn,
  };
}

/**
 * Validate `clientSettings` against `ClientSettingsSchema` with a round-trip check so unknown
 * nested keys or wrong types fail policy validation instead of silently dropping on clients.
 */
export function validateManagedClientSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
):
  | { readonly _tag: "Valid"; readonly entries: Readonly<Record<string, ManagedPolicySetting>> }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  const entries = Object.entries(settings);
  if (entries.length === 0) return { _tag: "Valid", entries: {} };

  const parsed: Array<{
    readonly path: string;
    readonly segments: PolicySettingSegments;
    readonly setting: ManagedPolicySetting;
  }> = [];

  for (const [path, setting] of entries) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((segment) => segment.length === 0)) {
      return { _tag: "Invalid", reason: `"clientSettings.${path}" is not a settings path` };
    }
    if (!Object.hasOwn(ClientSettingsSchema.fields, head)) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${path}" is not a client setting this version can manage`,
      };
    }
    parsed.push({ path, segments, setting });
  }

  const builtIn = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  const applied = parsed.reduce<unknown>(
    (tree, entry) => setManagedSettingPath(tree, entry.segments, entry.setting.value),
    builtIn,
  );
  const decoded = decodeClientSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed client setting has a value of the wrong type" };
  }
  const roundTrip = encodeClientSettingsSync(decoded.value);
  const lost = parsed.find(
    (entry) =>
      !managedSettingValuesEqual(
        getManagedSettingPath(roundTrip, entry.segments),
        entry.setting.value,
      ),
  );
  if (lost !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"clientSettings.${lost.path}" is not a client setting this version can manage, or its value is invalid`,
    };
  }
  const lockedByHead = new Map<string, Array<(typeof parsed)[number]>>();
  for (const entry of parsed) {
    if (!entry.setting.locked) continue;
    const head = entry.segments[0];
    if (head === undefined) continue;
    const group = lockedByHead.get(head);
    if (group === undefined) {
      lockedByHead.set(head, [entry]);
    } else {
      group.push(entry);
    }
  }
  for (const [head, group] of lockedByHead) {
    if (!group.some((entry) => entry.segments.length > 1)) continue;
    const lockedApplied = group.reduce<unknown>(
      (tree, entry) => setManagedSettingPath(tree, entry.segments, entry.setting.value),
      builtIn,
    );
    const lockedDecoded = decodeClientSettingsExit(lockedApplied);
    if (Exit.isFailure(lockedDecoded)) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${head}" locks nested fields that depend on unlocked siblings; lock the required fields or "${head}" as a whole`,
      };
    }
    const lockedRoundTrip = encodeClientSettingsSync(lockedDecoded.value);
    const dropped = group.find(
      (entry) =>
        !managedSettingValuesEqual(
          getManagedSettingPath(lockedRoundTrip, entry.segments),
          entry.setting.value,
        ),
    );
    if (dropped !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${head}" locks nested fields that depend on unlocked siblings; lock the required fields or "${head}" as a whole`,
      };
    }
  }
  return { _tag: "Valid", entries: settings };
}

const isExplicitlyPersistedKey = (
  persistedKeys: ReadonlySet<string> | undefined,
  path: string,
): boolean => {
  if (persistedKeys === undefined) return false;
  const head = path.split(".")[0];
  return persistedKeys.has(path) || (head !== undefined && persistedKeys.has(head));
};

export interface ApplyManagedClientSettingsInput {
  readonly persisted: ClientSettings;
  readonly persistedKeys?: ReadonlySet<string> | undefined;
  readonly policy: Pick<ManagedPolicySummary, "clientSettings"> | undefined;
  readonly shell: UiShell;
}

const NO_CLIENT_POLICY_KEY = {};
const applyClientSettingsCache = new WeakMap<
  object,
  WeakMap<ClientSettings, Map<string, ClientSettings>>
>();
const MAX_VARIANTS_PER_PERSISTED = 16;

function computeManagedClientSettings(input: ApplyManagedClientSettingsInput): ClientSettings {
  const { persisted, persistedKeys, policy, shell } = input;
  const managedEntries = policy?.clientSettings;
  const hasPlanaDefaults = shell === "plana";
  const hasManagedEntries = managedEntries !== undefined && Object.keys(managedEntries).length > 0;

  if (!hasPlanaDefaults && !hasManagedEntries) {
    return persisted;
  }

  const builtInEncoded: unknown = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  let currentEncoded: unknown = encodeClientSettingsSync(persisted);
  let currentDecoded: ClientSettings = persisted;
  let changed = false;

  interface GroupedOverlay {
    readonly segments: PolicySettingSegments;
    readonly value: unknown;
    readonly locked: boolean;
  }

  // Group overlays by top-level key so related fields (e.g. a tagged union's `_tag` + dimensions)
  // validate together while a conflicting group still cannot discard unrelated locks.
  const groups = new Map<string, Array<GroupedOverlay>>();
  const addOverlay = (segments: PolicySettingSegments, value: unknown, locked: boolean) => {
    const head = segments[0];
    if (head === undefined) return;
    const list = groups.get(head);
    if (list === undefined) {
      groups.set(head, [{ segments, value, locked }]);
    } else {
      list.push({ segments, value, locked });
    }
  };

  if (hasPlanaDefaults) {
    for (const [key, value] of Object.entries(PLANA_DEFAULT_CLIENT_SETTINGS)) {
      if (value === undefined || isExplicitlyPersistedKey(persistedKeys, key)) continue;
      if (Reflect.get(persisted, key) === Reflect.get(DEFAULT_CLIENT_SETTINGS, key)) {
        addOverlay([key], value, false);
      }
    }
  }

  if (managedEntries !== undefined) {
    for (const [path, setting] of Object.entries(managedEntries)) {
      if (setting.locked || isExplicitlyPersistedKey(persistedKeys, path)) continue;
      addOverlay(path.split("."), setting.value, false);
    }
    for (const [path, setting] of Object.entries(managedEntries)) {
      if (!setting.locked) continue;
      addOverlay(path.split("."), setting.value, true);
    }
  }

  const tryApply = (base: unknown, entries: ReadonlyArray<GroupedOverlay>): boolean => {
    const candidate = entries.reduce<unknown>(
      (tree, entry) => setManagedSettingPath(tree, entry.segments, entry.value),
      base,
    );
    const decoded = decodeClientSettingsExit(candidate);
    if (Exit.isSuccess(decoded)) {
      currentEncoded = candidate;
      currentDecoded = decoded.value;
      changed = true;
      return true;
    }
    return false;
  };

  for (const [head, entries] of groups) {
    if (tryApply(currentEncoded, entries)) continue;
    const lockedEntries = entries.filter((entry) => entry.locked);
    if (lockedEntries.length === 0) continue;
    if (
      Predicate.isObject(builtInEncoded) &&
      tryApply(setManagedSettingPath(currentEncoded, [head], builtInEncoded[head]), entries)
    ) {
      continue;
    }
    if (lockedEntries.length < entries.length) {
      if (tryApply(currentEncoded, lockedEntries)) continue;
      if (Predicate.isObject(builtInEncoded)) {
        tryApply(
          setManagedSettingPath(currentEncoded, [head], builtInEncoded[head]),
          lockedEntries,
        );
      }
    }
  }

  return changed ? currentDecoded : persisted;
}

/**
 * Resolve effective `ClientSettings` across builtin, Plana, org defaults, user prefs, and org locks.
 * Memoized via `WeakMap` keyed on `policy.clientSettings` + `persisted` + `persistedKeys`/`shell`
 * so repeated React renders stay O(1).
 */
export function applyManagedClientSettings(input: ApplyManagedClientSettingsInput): ClientSettings {
  const { persisted, persistedKeys, policy, shell } = input;
  const managedEntries = policy?.clientSettings;
  if (
    shell !== "plana" &&
    (managedEntries === undefined || Object.keys(managedEntries).length === 0)
  ) {
    return persisted;
  }

  const policyKey = managedEntries ?? NO_CLIENT_POLICY_KEY;
  let byPersisted = applyClientSettingsCache.get(policyKey);
  if (byPersisted === undefined) {
    byPersisted = new WeakMap();
    applyClientSettingsCache.set(policyKey, byPersisted);
  }

  let byVariant = byPersisted.get(persisted);
  if (byVariant === undefined) {
    byVariant = new Map();
    byPersisted.set(persisted, byVariant);
  }

  const keysKey =
    persistedKeys === undefined || persistedKeys.size === 0
      ? ""
      : [...persistedKeys].sort().join("\0");
  const variantKey = `${shell}\0${keysKey}`;
  const cached = byVariant.get(variantKey);
  if (cached !== undefined) {
    return cached;
  }

  const resolved = computeManagedClientSettings(input);
  if (byVariant.size >= MAX_VARIANTS_PER_PERSISTED) {
    byVariant.clear();
  }
  byVariant.set(variantKey, resolved);
  return resolved;
}

export type ManagedClientSettingOrigin =
  | "builtin"
  | "plana_default"
  | "org_default"
  | "user"
  | "org_lock";

export interface ManagedClientSettingAttribution {
  readonly value: unknown;
  readonly origin: ManagedClientSettingOrigin;
  readonly locked: boolean;
}

export interface ResolvedManagedClientSettingsWithOrigins {
  readonly settings: ClientSettings;
  readonly origins: Readonly<Record<string, ManagedClientSettingAttribution>>;
}

const hasPersistedTopLevelOrNestedKey = (
  persistedKeys: ReadonlySet<string>,
  key: string,
): boolean => {
  if (persistedKeys.has(key)) return true;
  for (const entry of persistedKeys) {
    if (entry.startsWith(`${key}.`)) return true;
  }
  return false;
};

/**
 * Resolve effective `ClientSettings` alongside per-key origin attribution across the 5-layer
 * cascade (`builtin` -> `plana_default` -> `org_default` -> `user` -> `org_lock`).
 */
export function resolveManagedClientSettingsWithOrigins(
  input: ApplyManagedClientSettingsInput,
): ResolvedManagedClientSettingsWithOrigins {
  const settings = applyManagedClientSettings(input);
  const encodedResolved = encodeClientSettingsSync(settings);
  const orgEntries = input.policy?.clientSettings ?? {};
  const origins: Record<string, ManagedClientSettingAttribution> = {};

  for (const [key, value] of Object.entries(encodedResolved)) {
    const matchingOrgEntries = Object.entries(orgEntries).filter(
      ([path]) => path === key || path.startsWith(`${key}.`),
    );
    const hasLockedOrgEntry = matchingOrgEntries.some(([, entry]) => entry.locked);
    const hasOrgEntry = matchingOrgEntries.length > 0;
    const hasUser =
      input.persistedKeys !== undefined
        ? hasPersistedTopLevelOrNestedKey(input.persistedKeys, key)
        : !managedSettingValuesEqual(
            Reflect.get(input.persisted, key),
            Reflect.get(DEFAULT_CLIENT_SETTINGS, key),
          );
    const hasPlanaDefault =
      input.shell === "plana" && Object.hasOwn(PLANA_DEFAULT_CLIENT_SETTINGS, key);

    let origin: ManagedClientSettingOrigin = "builtin";
    let locked = false;
    if (hasLockedOrgEntry) {
      origin = "org_lock";
      locked = true;
    } else if (hasUser) {
      origin = "user";
    } else if (hasOrgEntry) {
      origin = "org_default";
    } else if (hasPlanaDefault) {
      origin = "plana_default";
    }
    origins[key] = { value, origin, locked };
  }

  return { settings, origins };
}

type MutableClientSettingsPatch = {
  -readonly [K in keyof ClientSettingsPatch]?: ClientSettingsPatch[K];
};

const isClientSettingsPatchKey = (key: string): key is keyof ClientSettingsPatch =>
  Object.hasOwn(ClientSettingsPatch.fields, key);

const copyUnlockedPatchKey = <K extends keyof ClientSettingsPatch>(
  target: MutableClientSettingsPatch,
  source: ClientSettingsPatch,
  key: K,
): void => {
  const value = source[key];
  if (value !== undefined) {
    target[key] = value;
  }
};

/** Drop locked client setting keys so user writes cannot override a locked policy value. */
export function filterUnlockedClientSettingsPatch(
  patch: ClientSettingsPatch,
  policy: Pick<ManagedPolicySummary, "clientSettings"> | undefined,
): ClientSettingsPatch {
  if (policy?.clientSettings === undefined) return patch;
  const allowed: MutableClientSettingsPatch = {};
  for (const key of Object.keys(patch)) {
    if (isClientSettingsPatchKey(key) && !isManagedClientSettingPath(policy, key)) {
      copyUnlockedPatchKey(allowed, patch, key);
    }
  }
  return allowed;
}
