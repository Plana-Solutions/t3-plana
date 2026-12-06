import {
  DEFAULT_CLIENT_SETTINGS,
  type ManagedPolicySummary,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyManagedClientSettings,
  fillMissingManagedDefaults,
  filterUnlockedClientSettingsPatch,
  getManagedSettingPath,
  managedSettingValuesEqual,
  resolveManagedClientSettingsWithOrigins,
  setManagedSettingPath,
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "./managedPolicy.ts";

describe("shared managedPolicy helpers", () => {
  it("reads, writes, fills, and compares nested setting paths", () => {
    const base = { a: { b: 1, c: 2 } };
    expect(getManagedSettingPath(base, ["a", "b"])).toBe(1);
    expect(getManagedSettingPath(base, ["a", "missing"])).toBeUndefined();
    expect(getManagedSettingPath(base, ["toString"])).toBeUndefined();

    const updated = setManagedSettingPath(base, ["a", "b"], 10);
    expect(updated).toEqual({ a: { b: 10, c: 2 } });

    const removed = setManagedSettingPath(base, ["a", "b"], undefined);
    expect(removed).toEqual({ a: { c: 2 } });

    expect(fillMissingManagedDefaults({ a: { b: 10 } }, base)).toEqual({ a: { b: 10, c: 2 } });
    expect(managedSettingValuesEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(managedSettingValuesEqual({ a: [1, 2] }, { a: [1, 3] })).toBe(false);
  });

  it("validates server settings including credential checks and runtime ceilings", () => {
    const valid = validateManagedServerSettings({
      "storageCleanup.logsAfterDays": { value: 30, locked: true },
      defaultRuntimeMode: { value: "approval-required", locked: false },
    });
    expect(valid._tag).toBe("Valid");

    const invalidPath = validateManagedServerSettings({
      "storageCleanup.logsAfterDayz": { value: 30, locked: true },
    });
    expect(invalidPath._tag).toBe("Invalid");

    const invalidCeiling = validateManagedServerSettings(
      { defaultRuntimeMode: { value: "full-access", locked: true } },
      "auto-accept-edits",
    );
    expect(invalidCeiling._tag).toBe("Invalid");

    const customCredential = validateManagedServerSettings(
      {
        providerInstances: {
          value: {
            codex: {
              driver: ProviderDriverKind.make("codex"),
              config: { launchArgs: "--foo" },
            },
          },
          locked: true,
        },
      },
      undefined,
      { hasCredential: () => true },
    );
    expect(customCredential._tag).toBe("Invalid");
  });

  it("validates client settings including nested locked union constraints", () => {
    expect(
      validateManagedClientSettings({
        toolCallVisibility: { value: "zen", locked: true },
        language: { value: "sv", locked: false },
      })._tag,
    ).toBe("Valid");

    expect(
      validateManagedClientSettings({
        "browserDefaultViewport._tag": { value: "freeform", locked: false },
        "browserDefaultViewport.width": { value: 3840, locked: true },
      })._tag,
    ).toBe("Invalid");
  });

  it("memoizes applyManagedClientSettings by WeakMap and reflects mutated persistedKeys", () => {
    const policy: ManagedPolicySummary = {
      organization: "Plana",
      lockedSettings: [],
      clientSettings: {
        toolCallVisibility: { value: "hideAll", locked: true },
        wordWrap: { value: false, locked: false },
      },
    };
    const persisted = { ...DEFAULT_CLIENT_SETTINGS, wordWrap: true };
    const persistedKeys = new Set<string>();

    const first = applyManagedClientSettings({
      persisted,
      persistedKeys,
      policy,
      shell: "plana",
    });
    const second = applyManagedClientSettings({
      persisted,
      persistedKeys,
      policy,
      shell: "plana",
    });
    expect(second).toBe(first);
    expect(first.toolCallVisibility).toBe("hideAll");
    expect(first.wordWrap).toBe(false);
    expect(first.language).toBe("sv");

    persistedKeys.add("wordWrap");
    const afterUserOverride = applyManagedClientSettings({
      persisted,
      persistedKeys,
      policy,
      shell: "plana",
    });
    expect(afterUserOverride).not.toBe(first);
    expect(afterUserOverride.wordWrap).toBe(true);
    expect(afterUserOverride.toolCallVisibility).toBe("hideAll");
  });

  it("resolves effective client settings with 5-layer origin attribution", () => {
    const policy: ManagedPolicySummary = {
      organization: "Acme",
      lockedSettings: [],
      clientSettings: {
        language: { value: "nb", locked: false },
        toolCallVisibility: { value: "hideAll", locked: true },
        wordWrap: { value: false, locked: false },
      },
    };
    const result = resolveManagedClientSettingsWithOrigins({
      persisted: {
        ...DEFAULT_CLIENT_SETTINGS,
        language: "en",
        toolCallVisibility: "showAll",
      },
      persistedKeys: new Set(["language", "toolCallVisibility"]),
      policy,
      shell: "plana",
    });

    expect(result.settings.language).toBe("en");
    expect(result.settings.wordWrap).toBe(false);
    expect(result.settings.toolCallVisibility).toBe("hideAll");
    expect(result.settings.fontFamilySans).toBe("Instrument Sans Variable");

    expect(result.origins.toolCallVisibility).toEqual({
      value: "hideAll",
      origin: "org_lock",
      locked: true,
    });
    expect(result.origins.language).toEqual({
      value: "en",
      origin: "user",
      locked: false,
    });
    expect(result.origins.wordWrap).toEqual({
      value: false,
      origin: "org_default",
      locked: false,
    });
    expect(result.origins.fontFamilySans).toEqual({
      value: "Instrument Sans Variable",
      origin: "plana_default",
      locked: false,
    });
    expect(result.origins.diffIgnoreWhitespace).toEqual({
      value: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
      origin: "builtin",
      locked: false,
    });
  });

  it("filters locked keys from client settings patches without dropping unlocked keys", () => {
    const policy: ManagedPolicySummary = {
      organization: "Plana",
      lockedSettings: [],
      clientSettings: {
        toolCallVisibility: { value: "zen", locked: true },
        language: { value: "sv", locked: false },
        "browserDefaultViewport.width": { value: 1280, locked: true },
      },
    };
    expect(
      filterUnlockedClientSettingsPatch(
        {
          toolCallVisibility: "showAll",
          language: "en",
          browserDefaultViewport: { _tag: "freeform", width: 800, height: 600 },
        },
        policy,
      ),
    ).toEqual({ language: "en" });
  });
});
