import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ManagedPolicyDocument,
  type ManagedPolicySetting,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { setNestedPath } from "@t3tools/shared/managedPolicySettings";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  CLIENT_SETTING_ADMIN,
  SERVER_SETTING_ADMIN,
  policyField,
  withPolicyEntry,
  withUi,
  type ManagedSettingRef,
} from "../../plana/companyPolicy.logic";

const SETTING_BY_ROW = new Map<string, ManagedSettingRef>([
  ...Object.entries(SERVER_SETTING_ADMIN).map(
    ([key, rowId]) => [rowId, { scope: "server", key }] as const,
  ),
  ...Object.entries(CLIENT_SETTING_ADMIN).map(
    ([key, rowId]) => [rowId, { scope: "client", key }] as const,
  ),
]);
const SETTING_BY_KEY = new Map([...SETTING_BY_ROW.values()].map((ref) => [ref.key, ref]));

export const settingForRow = (rowId: string | undefined) =>
  rowId === undefined ? null : (SETTING_BY_ROW.get(rowId) ?? null);
export const settingForKey = (key: string) => SETTING_BY_KEY.get(key) ?? null;

const fieldSchema = (ref: ManagedSettingRef) =>
  (
    (ref.scope === "server"
      ? ServerSettings.fields
      : ClientSettingsSchema.fields) as unknown as Readonly<
      Record<string, Schema.Codec<unknown, unknown>>
    >
  )[ref.key];

export type PolicyRule = "user" | "default" | "locked";

export function policyRule(document: ManagedPolicyDocument, ref: ManagedSettingRef): PolicyRule {
  const entries = Object.entries(document[policyField(ref.scope)] ?? {}).filter(
    ([path]) => path === ref.key || path.startsWith(`${ref.key}.`),
  );
  return entries.length === 0
    ? "user"
    : entries.some(([, entry]) => entry.locked)
      ? "locked"
      : "default";
}

export function withPolicyValues(
  document: ManagedPolicyDocument,
  patch: Readonly<Record<string, unknown>>,
  resolveKey: (key: string) => ManagedSettingRef | null,
): ManagedPolicyDocument {
  return Object.entries(patch).reduce((current, [key, value]) => {
    const ref = resolveKey(key);
    const schema = ref ? fieldSchema(ref) : undefined;
    if (!ref || !schema || value === undefined) return current;
    const encoded = Schema.encodeUnknownExit(schema)(value);
    return Exit.isFailure(encoded)
      ? current
      : withPolicyEntry(current, ref, {
          value: encoded.value,
          locked: policyRule(current, ref) === "locked",
        });
  }, document);
}

const decodedEntries = (
  entries: Readonly<Record<string, ManagedPolicySetting>> | undefined,
  scope: ManagedSettingRef["scope"],
  defaults: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const encoded = new Map<string, { schema: Schema.Codec<unknown, unknown>; value: unknown }>();
  for (const [path, entry] of Object.entries(entries ?? {}).toSorted(
    ([a], [b]) => a.length - b.length,
  )) {
    const [key = "", ...field] = path.split(".");
    const schema = fieldSchema({ scope, key });
    if (!schema) continue;
    const builtIn = Schema.encodeUnknownExit(schema)(defaults[key]);
    const base = encoded.get(key)?.value ?? (Exit.isSuccess(builtIn) ? builtIn.value : undefined);
    encoded.set(key, { schema, value: setNestedPath(base, field, entry.value) });
  }
  return Object.fromEntries(
    [...encoded].flatMap(([key, { schema, value }]) => {
      const decoded = Schema.decodeUnknownExit(schema)(value);
      return Exit.isSuccess(decoded) ? [[key, decoded.value]] : [];
    }),
  );
};

/** What a new user of the organization starts with: built-in defaults under the policy's values. */
export const policyDraftSettings = (document: ManagedPolicyDocument): UnifiedSettings =>
  ({
    ...DEFAULT_CLIENT_SETTINGS,
    ...decodedEntries(document.clientSettings, "client", DEFAULT_CLIENT_SETTINGS),
    ...DEFAULT_SERVER_SETTINGS,
    ...decodedEntries(document.settings, "server", DEFAULT_SERVER_SETTINGS),
  }) as UnifiedSettings;

export function withHiddenSetting(
  document: ManagedPolicyDocument,
  key: string,
  hidden: boolean,
): ManagedPolicyDocument {
  const rest = (document.ui?.hiddenSettings ?? []).filter((candidate) => candidate !== key);
  const next = hidden ? [...rest, key] : rest;
  return withUi(document, { hiddenSettings: next.length === 0 ? undefined : next });
}

export function withSettingsSection(
  document: ManagedPolicyDocument,
  paths: readonly string[],
  path: string,
  visible: boolean,
): ManagedPolicyDocument {
  const current = document.ui?.settingsSections ?? paths;
  if (current.includes(path) === visible) return document;
  const [first, ...rest] = visible
    ? [...current, path]
    : current.filter((section) => section !== path);
  if (!first) return document;
  const next = [first, ...rest] as const;
  return withUi(document, {
    settingsSections:
      paths.length === next.length && paths.every((candidate) => next.includes(candidate))
        ? undefined
        : next,
  });
}
