import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  ManagedPolicyDocument,
  effectiveHiddenSurfaces,
  type ClientSettings,
  type ClientSettingsPatch,
  type UiShell,
  type UiSurface,
} from "@t3tools/contracts";
import {
  resolveManagedClientSettingsWithOrigins,
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export class PolicyValidationError extends Schema.TaggedError<PolicyValidationError>()(
  "PolicyValidationError",
  {
    target: Schema.Literals([
      "policy-document",
      "server-settings",
      "client-settings",
      "user-settings",
      "secret-name",
    ]),
    key: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    switch (this.target) {
      case "policy-document":
        return this.reason
          ? `Invalid ManagedPolicyDocument: ${this.reason}`
          : "Invalid ManagedPolicyDocument.";
      case "server-settings":
      case "client-settings":
        return this.reason ?? `Invalid ${this.target}.`;
      case "user-settings":
        if (this.key !== undefined) {
          return `Unknown user client setting "${this.key}".`;
        }
        return this.reason ?? "One or more user client settings have an invalid value.";
      case "secret-name":
        return `Invalid secret name "${this.key ?? ""}". Use letters, numbers, _, ., or -.`;
    }
  }
}

const decodePolicyStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);

/** Strictly validate an org `ManagedPolicyDocument` using the exact shared contracts validators. */
export const validateOrgPolicyDocument = Effect.fn("PolicyResolution.validateOrgPolicyDocument")(
  function* (raw: unknown) {
    const decoded = decodePolicyStrictExit(raw);
    if (Exit.isFailure(decoded)) {
      const err = Cause.squash(decoded.cause);
      const detail = Schema.isSchemaError(err)
        ? err.message.replace(/\s*\n\s*/g, " ")
        : String(err);
      return yield* new PolicyValidationError({
        target: "policy-document",
        reason: detail,
      });
    }
    const document = decoded.value;
    const serverValidation = validateManagedServerSettings(
      document.settings ?? {},
      document.limits?.maxRuntimeMode,
    );
    if (serverValidation._tag === "Invalid") {
      return yield* new PolicyValidationError({
        target: "server-settings",
        reason: serverValidation.reason,
      });
    }
    const clientValidation = validateManagedClientSettings(document.clientSettings ?? {});
    if (clientValidation._tag === "Invalid") {
      return yield* new PolicyValidationError({
        target: "client-settings",
        reason: clientValidation.reason,
      });
    }
    return document;
  },
);

/** Validate a user's synced `ClientSettingsPatch` so unknown/wrong-type fields are rejected. */
export const validateUserClientSettingsPatch = Effect.fn(
  "PolicyResolution.validateUserClientSettingsPatch",
)(function* (raw: unknown) {
  if (!Predicate.isObject(raw)) {
    return yield* new PolicyValidationError({
      target: "user-settings",
      reason: "User settings payload must be a JSON object.",
    });
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(ClientSettingsSchema.fields, key)) {
      return yield* new PolicyValidationError({
        target: "user-settings",
        key,
      });
    }
  }
  const merged = { ...encodeClientSettings(DEFAULT_CLIENT_SETTINGS), ...raw };
  const decoded = decodeClientSettingsExit(merged);
  if (Exit.isFailure(decoded)) {
    return yield* new PolicyValidationError({
      target: "user-settings",
      reason: "One or more user client settings have an invalid value.",
    });
  }
  const values: Record<string, unknown> = decoded.value;
  return Object.fromEntries(
    Object.keys(raw).map((key) => [key, values[key]]),
  ) as ClientSettingsPatch;
});

export type SettingOrigin = "builtin" | "plana_default" | "org_default" | "user" | "org_locked";

export interface ResolvedField {
  readonly value: unknown;
  readonly origin: SettingOrigin;
  readonly locked: boolean;
}

export interface EffectiveUserConfig {
  readonly orgId: string;
  readonly userId: string;
  readonly shell: UiShell;
  readonly hiddenSurfaces: ReadonlyArray<UiSurface>;
  readonly settingsSectionAllowlist: ReadonlyArray<string> | null;
  readonly clientSettings: ClientSettings;
  readonly origins: Readonly<Record<string, ResolvedField>>;
  readonly policyVersion: number | null;
}

/** Resolve the 5-layer cascade (builtin -> Plana -> org defaults -> user -> org locks) with field origins. */
export function resolveEffectiveUserConfig(input: {
  readonly orgId: string;
  readonly userId: string;
  readonly orgPolicy: ManagedPolicyDocument | null;
  readonly policyVersion: number | null;
  readonly userSettings: ClientSettingsPatch | null;
}): EffectiveUserConfig {
  const ui = input.orgPolicy?.ui;
  const shell: UiShell = ui?.shell ?? "plana";
  const hiddenSurfaces: ReadonlyArray<UiSurface> = effectiveHiddenSurfaces(ui);

  const userEntries = input.userSettings ?? {};
  const persistedKeys = new Set(Object.keys(userEntries));
  const persisted: ClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    ...userEntries,
  };
  const { settings: resolved, origins: sharedOrigins } = resolveManagedClientSettingsWithOrigins({
    persisted,
    persistedKeys,
    policy: input.orgPolicy?.clientSettings
      ? { clientSettings: input.orgPolicy.clientSettings }
      : undefined,
    shell,
  });

  const origins: Record<string, ResolvedField> = {};
  for (const [key, entry] of Object.entries(sharedOrigins)) {
    origins[key] = {
      value: entry.value,
      origin: entry.origin === "org_lock" ? "org_locked" : entry.origin,
      locked: entry.locked,
    };
  }

  return {
    orgId: input.orgId,
    userId: input.userId,
    shell,
    hiddenSurfaces,
    settingsSectionAllowlist: ui?.settingsSections ? [...ui.settingsSections] : null,
    clientSettings: resolved,
    origins,
    policyVersion: input.policyVersion,
  };
}
