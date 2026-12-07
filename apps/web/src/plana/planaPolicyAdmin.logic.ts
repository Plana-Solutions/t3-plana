import {
  PLANA_DEFAULT_CLIENT_SETTINGS,
  applyManagedClientSettings,
  effectiveHiddenSurfaces,
  validateManagedClientSettings,
} from "@t3tools/client-runtime/policy";
import {
  ClientSettingsPatch,
  DEFAULT_CLIENT_SETTINGS,
  ManagedPolicyDocument,
  SecretReference,
  type ClientSettings,
  type ManagedPolicySetting,
  type ManagedPolicySummary,
  type ManagedPolicyTheme,
  type RuntimeMode,
  type UiShell,
  type UiSurface,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import type { ThemeDefinition } from "../themePalette";

export type PolicyAdminScope = "defaults" | "org" | "user";
export type PolicyAdminTab = "ui" | "limits" | "secrets" | "audit";

export interface ManagedClientFieldOption {
  readonly value: string;
  readonly label: string | Msg;
}

export interface ManagedClientFieldDescriptor {
  readonly key: keyof ClientSettings & string;
  readonly label: string | Msg;
  readonly description: string | Msg;
  readonly control: "select" | "boolean";
  readonly options?: ReadonlyArray<ManagedClientFieldOption>;
}

/** Curated client settings surfaced in the Scope-Switcher Admin UI. */
export const MANAGED_CLIENT_SETTING_FIELDS: ReadonlyArray<ManagedClientFieldDescriptor> = [
  {
    key: "toolCallVisibility",
    label: msg("Tool call visibility"),
    description: msg("Controls how much raw agent tool output appears inside chat threads."),
    control: "select",
    options: [
      { value: "zen", label: msg("Zen (cleanest)") },
      { value: "hideAll", label: msg("Hide all tool calls") },
      { value: "hideSuccessful", label: msg("Hide successful") },
      { value: "showAll", label: msg("Show all") },
    ],
  },
  {
    key: "language",
    label: msg("Default language"),
    description: msg("Interface language applied before a user picks their own locale."),
    control: "select",
    options: [
      { value: "sv", label: msg("Svenska (sv)") },
      { value: "en", label: msg("English (en)") },
      { value: "system", label: msg("System locale") },
    ],
  },
  {
    key: "sidebarThreadSortOrder",
    label: msg("Sidebar thread sort order"),
    description: msg("Default ordering for conversations in Plana and T3 sidebars."),
    control: "select",
    options: [
      { value: "updated_at", label: msg("Recently updated") },
      { value: "created_at", label: msg("Recently created") },
    ],
  },
  {
    key: "fontFamilySans",
    label: msg("Interface font"),
    description: msg("Typeface for the interface; users can still pick their own unless locked."),
    control: "select",
    options: [
      { value: "Instrument Sans Variable", label: msg("Instrument Sans (Plana)") },
      { value: "Inter Variable", label: msg("Inter (T3 Code)") },
    ],
  },
  {
    key: "showSkillsInSlashMenu",
    label: msg("Show skills in slash menu"),
    description: msg("Include agent skill shortcuts in the composer `/` menu."),
    control: "boolean",
  },
  {
    key: "proactivePanelsEnabled",
    label: msg("Proactive side panels"),
    description: msg("Allow side panels to open automatically when agents produce artifacts."),
    control: "boolean",
  },
];

export const ALL_UI_SURFACES: ReadonlyArray<{
  readonly id: UiSurface;
  readonly label: string | Msg;
}> = [
  { id: "git", label: msg("Git & pull requests") },
  { id: "dev", label: msg("Developer tools (terminal, diffs, preview)") },
  { id: "modelPicker", label: msg("Model & effort picker") },
  { id: "accessControls", label: msg("Permission mode selector") },
  { id: "workspaceDetails", label: msg("Workspace details panel") },
];

export const RUNTIME_MODE_OPTIONS: ReadonlyArray<{
  readonly value: RuntimeMode | "";
  readonly label: string | Msg;
}> = [
  { value: "", label: msg("No ceiling") },
  { value: "approval-required", label: msg("Supervised (approval required)") },
  { value: "auto-accept-edits", label: msg("Auto-accept edits") },
  { value: "auto", label: msg("Auto") },
  { value: "full-access", label: msg("Full access") },
];

export interface PolicyAdminDraft {
  /** Preserved untouched fields from a fetched document so saving never strips unedited rules. */
  readonly baseDocument?: ManagedPolicyDocument | undefined;
  /** ETag of the fetched org policy for optimistic concurrency (`If-Match`), or `null` if none exists yet. */
  readonly baseEtag?: string | null | undefined;
  readonly organization: string;
  readonly supportUrl: string;
  readonly shell: UiShell;
  readonly hidden: ReadonlyArray<UiSurface>;
  readonly maxRuntimeMode: RuntimeMode | "";
  readonly telemetryAllowed: boolean;
  readonly connectAllowed: boolean;
  readonly webhookTasksAllowed: boolean;
  readonly clientSettings: Readonly<Record<string, ManagedPolicySetting>>;
  readonly theme?: ManagedPolicyTheme | undefined;
}

/** Snapshots a theme from the admin's own library into the policy's theme-file format. */
export function policyThemeFromCustomTheme(
  theme: ThemeDefinition,
  locked: boolean,
): ManagedPolicyTheme {
  return {
    value: {
      id: theme.id,
      name: theme.label.trim().slice(0, 48),
      appearance: theme.appearance,
      colors: theme.colors,
      ...(theme.variants ? { variants: theme.variants } : {}),
      ...(theme.css ? { css: theme.css } : {}),
    },
    locked,
  };
}

export function createInitialPolicyDraft(
  activePolicy: ManagedPolicySummary | undefined,
): PolicyAdminDraft {
  const shell = activePolicy?.ui?.shell ?? "plana";
  return {
    organization: activePolicy?.organization ?? "Plana",
    supportUrl: activePolicy?.supportUrl ?? "",
    shell,
    hidden: [...effectiveHiddenSurfaces(activePolicy?.ui)],
    maxRuntimeMode: activePolicy?.limits?.maxRuntimeMode ?? "",
    telemetryAllowed: activePolicy?.limits?.telemetry !== false,
    connectAllowed: activePolicy?.limits?.connect !== false,
    webhookTasksAllowed: activePolicy?.limits?.webhookTasks !== false,
    clientSettings: { ...activePolicy?.clientSettings },
    theme: activePolicy?.ui?.theme,
  };
}

export function draftToPolicyDocument(draft: PolicyAdminDraft): ManagedPolicyDocument {
  const base = draft.baseDocument;
  const organization = draft.organization.trim() || "Plana";
  const supportUrl = draft.supportUrl.trim();

  // Preserve unmanaged limit fields (clients, providers, updates, previewTunnel, etc.) from base.
  const {
    maxRuntimeMode: _oldMax,
    telemetry: _oldTelemetry,
    connect: _oldConnect,
    webhookTasks: _oldWebhook,
    ...preservedLimits
  } = base?.limits ?? {};
  const mergedLimits = {
    ...preservedLimits,
    ...(draft.maxRuntimeMode !== "" ? { maxRuntimeMode: draft.maxRuntimeMode } : {}),
    ...(!draft.telemetryAllowed ? { telemetry: false } : {}),
    ...(!draft.connectAllowed ? { connect: false } : {}),
    ...(!draft.webhookTasksAllowed ? { webhookTasks: false } : {}),
  };
  const hasLimits = Object.keys(mergedLimits).length > 0;

  const clientEntries = Object.fromEntries(
    Object.entries(draft.clientSettings).filter(([, entry]) => entry.value !== undefined),
  );
  const hasClientSettings = Object.keys(clientEntries).length > 0;

  return {
    schemaVersion: 1,
    organization,
    ...(supportUrl ? { supportUrl } : {}),
    ...(base?.settings !== undefined ? { settings: base.settings } : {}),
    ui: {
      ...(base?.ui?.settingsSections !== undefined
        ? { settingsSections: base.ui.settingsSections }
        : {}),
      shell: draft.shell,
      hidden: [...draft.hidden],
      ...(draft.theme !== undefined ? { theme: draft.theme } : {}),
    },
    ...(hasClientSettings ? { clientSettings: clientEntries } : {}),
    ...(hasLimits ? { limits: mergedLimits } : {}),
    ...(base?.braintrust !== undefined ? { braintrust: base.braintrust } : {}),
  };
}

const decodeDocumentStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

export function validatePolicyDraft(
  draft: PolicyAdminDraft,
  resolve: MessageResolver = m,
): string | undefined {
  const document = draftToPolicyDocument(draft);
  const decoded = decodeDocumentStrictExit(document);
  if (Exit.isFailure(decoded)) {
    return resolve(msg("Policy draft does not match ManagedPolicyDocument schema."));
  }
  const clientCheck = validateManagedClientSettings(document.clientSettings ?? {});
  if (clientCheck._tag === "Invalid") {
    return clientCheck.reason;
  }
  return undefined;
}

export type EffectiveOriginLabel =
  | "Builtin"
  | "Plana default"
  | "Org default"
  | "User"
  | "Locked by org";

export const EFFECTIVE_ORIGIN_LABELS: Record<EffectiveOriginLabel, string | Msg> = {
  Builtin: msg("Builtin"),
  "Plana default": msg("Plana default"),
  "Org default": msg("Org default"),
  User: msg("User"),
  "Locked by org": msg("Locked by org"),
};

export interface PreviewResolutionRow {
  readonly key: string;
  readonly value: unknown;
  readonly origin: EffectiveOriginLabel;
  readonly locked: boolean;
}

export function resolvePreviewRows(input: {
  readonly draft: PolicyAdminDraft;
  readonly userOverrides: ClientSettingsPatch;
}): ReadonlyArray<PreviewResolutionRow> {
  const summary: ManagedPolicySummary = {
    organization: input.draft.organization.trim() || "Plana",
    lockedSettings: [],
    clientSettings: input.draft.clientSettings,
    ui: { shell: input.draft.shell, hidden: [...input.draft.hidden] },
  };
  const persisted: ClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    ...input.userOverrides,
  };
  const persistedKeys = new Set(Object.keys(input.userOverrides));
  const resolved = applyManagedClientSettings({
    persisted,
    persistedKeys,
    policy: summary,
    shell: input.draft.shell,
  });

  return MANAGED_CLIENT_SETTING_FIELDS.map((field) => {
    const orgEntry = input.draft.clientSettings[field.key];
    const hasUser = field.key in input.userOverrides;
    const hasPlanaDefault =
      input.draft.shell === "plana" && field.key in PLANA_DEFAULT_CLIENT_SETTINGS;
    let origin: EffectiveOriginLabel = "Builtin";
    if (orgEntry?.locked) {
      origin = "Locked by org";
    } else if (hasUser) {
      origin = "User";
    } else if (orgEntry) {
      origin = "Org default";
    } else if (hasPlanaDefault) {
      origin = "Plana default";
    }
    return {
      key: field.key,
      value: resolved[field.key],
      origin,
      locked: orgEntry?.locked === true,
    };
  });
}

export function policyDocumentToDraft(document: ManagedPolicyDocument): PolicyAdminDraft {
  const shell = document.ui?.shell ?? "plana";
  return {
    baseDocument: document,
    organization: document.organization,
    supportUrl: document.supportUrl ?? "",
    shell,
    hidden: [...effectiveHiddenSurfaces(document.ui)],
    maxRuntimeMode: document.limits?.maxRuntimeMode ?? "",
    telemetryAllowed: document.limits?.telemetry !== false,
    connectAllowed: document.limits?.connect !== false,
    webhookTasksAllowed: document.limits?.webhookTasks !== false,
    clientSettings: { ...document.clientSettings },
    theme: document.ui?.theme,
  };
}

export const RemoteSecretMetaSchema = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  userId: Schema.NullOr(Schema.String),
  name: Schema.String,
  kind: Schema.Literals(["encrypted", "reference"]),
  providerRef: Schema.NullOr(SecretReference),
  keyVersion: Schema.Number,
  updatedBy: Schema.String,
  updatedAt: Schema.String,
});
export type RemoteSecretMeta = typeof RemoteSecretMetaSchema.Type;

export const RemoteAuditRowSchema = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  userId: Schema.NullOr(Schema.String),
  scope: Schema.Literals(["org_policy", "user_settings", "org_secret", "user_secret"]),
  action: Schema.String,
  key: Schema.String,
  actor: Schema.String,
  summary: Schema.String,
  createdAt: Schema.String,
});
export type RemoteAuditRow = typeof RemoteAuditRowSchema.Type;

const UserSettingsResponseSchema = Schema.Struct({
  orgId: Schema.String,
  userId: Schema.String,
  settings: ClientSettingsPatch,
});

const StoredOrgPolicySchema = Schema.Struct({
  orgId: Schema.String,
  version: Schema.Number,
  etag: Schema.String,
  document: ManagedPolicyDocument,
  updatedBy: Schema.String,
  updatedAt: Schema.String,
});

const SecretsListResponseSchema = Schema.Struct({
  secrets: Schema.Array(RemoteSecretMetaSchema),
});

const PutSecretResponseSchema = Schema.Struct({
  secret: RemoteSecretMetaSchema,
});

const DeleteSecretResponseSchema = Schema.Struct({
  removed: Schema.Boolean,
});

const AuditLogResponseSchema = Schema.Struct({
  entries: Schema.Array(RemoteAuditRowSchema),
});

const ControlPlaneErrorBodySchema = Schema.Struct({
  error: Schema.optional(Schema.String),
});

export interface ControlPlaneConnection {
  readonly apiUrl: string;
  readonly orgId: string;
  readonly adminToken: string;
  readonly userId: string;
}

export interface ControlPlaneStateSnapshot {
  readonly targetKey: string;
  readonly policyExists: boolean;
  readonly draft: PolicyAdminDraft;
  readonly userOverrides: ClientSettingsPatch;
  readonly secrets: ReadonlyArray<RemoteSecretMeta>;
  readonly auditEntries: ReadonlyArray<RemoteAuditRow>;
}

export class PolicyControlPlaneUrlError extends Schema.TaggedError<PolicyControlPlaneUrlError>()(
  "PolicyControlPlaneUrlError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class PolicyControlPlaneRequestError extends Schema.TaggedError<PolicyControlPlaneRequestError>()(
  "PolicyControlPlaneRequestError",
  {
    resource: Schema.String,
    status: Schema.optional(Schema.Number),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type PolicyControlPlaneError = PolicyControlPlaneUrlError | PolicyControlPlaneRequestError;

export function isAllowedControlPlaneApiUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function controlPlaneTargetKey(
  conn: {
    readonly apiUrl: string;
    readonly orgId: string;
    readonly userId: string;
  },
  scope: PolicyAdminScope,
): string {
  return `${conn.apiUrl}|${conn.orgId.trim()}|${conn.userId.trim()}|${scope}`;
}

export const policyAdminHttpLayer = Layer.merge(
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
);

const requireControlPlaneUrl = (
  apiUrl: string,
  detail: string | Msg,
): Effect.Effect<string, PolicyControlPlaneUrlError> =>
  isAllowedControlPlaneApiUrl(apiUrl)
    ? Effect.succeed(apiUrl.trim().replace(/\/+$/, ""))
    : Effect.fail(new PolicyControlPlaneUrlError({ detail: m(detail) }));

const withControlPlaneHeaders =
  (adminToken: string, extra?: Readonly<Record<string, string>>) =>
  (request: HttpClientRequest.HttpClientRequest) =>
    request.pipe(
      HttpClientRequest.bearerToken(adminToken.trim()),
      HttpClientRequest.setHeader("x-actor", "plana-admin-ui"),
      extra ? HttpClientRequest.setHeaders(extra) : (req) => req,
    );

const readApiErrorDetail = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.schemaBodyJson(ControlPlaneErrorBodySchema)(response).pipe(
    Effect.map((body) => body.error?.trim() || `HTTP ${response.status}`),
    Effect.orElseSucceed(() => `HTTP ${response.status}`),
  );

const decodeJsonResponse = <S extends Schema.Top & { readonly DecodingServices: never }>(
  resource: string,
  schema: S,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<S["Type"], PolicyControlPlaneRequestError> =>
  HttpClientResponse.schemaBodyJson(schema)(response).pipe(
    Effect.mapError(
      (error) =>
        new PolicyControlPlaneRequestError({
          resource,
          status: response.status,
          detail: m(msg`Failed to decode ${{ resource }} response: ${{ detail: error.message }}`),
        }),
    ),
  );

const executeControlPlaneRequest = Effect.fn("PlanaPolicyAdmin.executeRequest")(function* (
  resource: string,
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = yield* HttpClient.HttpClient;
  return yield* client.execute(request).pipe(
    Effect.mapError(
      (error) =>
        new PolicyControlPlaneRequestError({
          resource,
          detail: error.message,
        }),
    ),
  );
});

const requireOkResponse = Effect.fn("PlanaPolicyAdmin.requireOkResponse")(function* (
  resource: string,
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status >= 200 && response.status < 300) {
    return response;
  }
  const detail = yield* readApiErrorDetail(response);
  return yield* new PolicyControlPlaneRequestError({
    resource,
    status: response.status,
    detail: m(msg`Failed to load ${{ resource }} (${{ detail }}).`),
  });
});

const resolvePolicyOrgId = (conn: ControlPlaneConnection): string => conn.orgId.trim() || "acme";

const resolvePolicyUserId = (conn: ControlPlaneConnection): string =>
  conn.userId.trim() || "default";

export const fetchControlPlaneStateEffect = Effect.fn("PlanaPolicyAdmin.fetchControlPlaneState")(
  function* (conn: ControlPlaneConnection, scope: PolicyAdminScope) {
    const apiUrl = yield* requireControlPlaneUrl(
      conn.apiUrl,
      msg("Policy API URL must use https:// before sending bearer tokens."),
    );
    const encodedOrg = encodeURIComponent(resolvePolicyOrgId(conn));
    const encodedUser = encodeURIComponent(resolvePolicyUserId(conn));
    const auth = withControlPlaneHeaders(conn.adminToken);

    const [policyRes, userRes, secretsRes, auditRes] = yield* Effect.all(
      [
        executeControlPlaneRequest(
          "org policy",
          auth(HttpClientRequest.get(`${apiUrl}/v1/orgs/${encodedOrg}/policy`)),
        ),
        executeControlPlaneRequest(
          "user settings",
          auth(
            HttpClientRequest.get(`${apiUrl}/v1/orgs/${encodedOrg}/users/${encodedUser}/settings`),
          ),
        ).pipe(Effect.flatMap((res) => requireOkResponse("user settings", res))),
        executeControlPlaneRequest(
          "secrets",
          auth(
            HttpClientRequest.get(
              `${apiUrl}/v1/orgs/${encodedOrg}/secrets${scope === "user" ? `?userId=${encodedUser}` : ""}`,
            ),
          ),
        ).pipe(Effect.flatMap((res) => requireOkResponse("secrets", res))),
        executeControlPlaneRequest(
          "audit log",
          auth(HttpClientRequest.get(`${apiUrl}/v1/orgs/${encodedOrg}/audit`)),
        ).pipe(Effect.flatMap((res) => requireOkResponse("audit log", res))),
      ],
      { concurrency: "unbounded" },
    );

    if (policyRes.status !== 404 && (policyRes.status < 200 || policyRes.status >= 300)) {
      const detail = yield* readApiErrorDetail(policyRes);
      return yield* new PolicyControlPlaneRequestError({
        resource: "org policy",
        status: policyRes.status,
        detail: m(msg`Failed to load org policy (${{ detail }}).`),
      });
    }

    const policyExists = policyRes.status !== 404;
    const baseEtag = policyExists ? (policyRes.headers.etag ?? null) : null;
    const [policyDoc, userBody, secretsBody, auditBody] = yield* Effect.all(
      [
        policyExists
          ? decodeJsonResponse("org policy", ManagedPolicyDocument, policyRes)
          : Effect.succeed(null),
        decodeJsonResponse("user settings", UserSettingsResponseSchema, userRes),
        decodeJsonResponse("secrets", SecretsListResponseSchema, secretsRes),
        decodeJsonResponse("audit log", AuditLogResponseSchema, auditRes),
      ],
      { concurrency: "unbounded" },
    );

    const draft: PolicyAdminDraft =
      policyDoc !== null
        ? { ...policyDocumentToDraft(policyDoc), baseEtag }
        : { ...createInitialPolicyDraft(undefined), baseEtag: null };

    return {
      targetKey: controlPlaneTargetKey({ ...conn, apiUrl }, scope),
      policyExists,
      draft,
      userOverrides: userBody.settings,
      secrets: secretsBody.secrets,
      auditEntries: auditBody.entries,
    } satisfies ControlPlaneStateSnapshot;
  },
);

export const publishControlPlaneStateEffect = Effect.fn(
  "PlanaPolicyAdmin.publishControlPlaneState",
)(function* (input: {
  readonly conn: ControlPlaneConnection;
  readonly scope: PolicyAdminScope;
  readonly policyDocument: ManagedPolicyDocument;
  readonly expectedEtag?: string | null | undefined;
  readonly userOverrides: ClientSettingsPatch;
}) {
  const apiUrl = yield* requireControlPlaneUrl(
    input.conn.apiUrl,
    msg("Policy API URL must use https:// before sending bearer tokens."),
  );
  const orgId = resolvePolicyOrgId(input.conn);
  const encodedOrg = encodeURIComponent(orgId);

  if (input.scope === "user") {
    const userId = resolvePolicyUserId(input.conn);
    const encodedUser = encodeURIComponent(userId);
    const request = withControlPlaneHeaders(input.conn.adminToken)(
      HttpClientRequest.put(`${apiUrl}/v1/orgs/${encodedOrg}/users/${encodedUser}/settings`).pipe(
        HttpClientRequest.bodyJsonUnsafe(input.userOverrides),
      ),
    );
    const response = yield* executeControlPlaneRequest("user settings", request);
    if (response.status < 200 || response.status >= 300) {
      const detail = yield* readApiErrorDetail(response);
      return yield* new PolicyControlPlaneRequestError({
        resource: "user settings",
        status: response.status,
        detail,
      });
    }
    yield* decodeJsonResponse("user settings", UserSettingsResponseSchema, response);
    return m(msg`Saved user overrides for ${{ userId }}. Clients do not apply them yet.`);
  }

  const preconditionHeaders: Record<string, string> =
    input.expectedEtag === null
      ? { "if-none-match": "*" }
      : input.expectedEtag !== undefined
        ? { "if-match": input.expectedEtag }
        : {};
  const request = withControlPlaneHeaders(
    input.conn.adminToken,
    preconditionHeaders,
  )(
    HttpClientRequest.put(`${apiUrl}/v1/orgs/${encodedOrg}/policy`).pipe(
      HttpClientRequest.bodyJsonUnsafe(input.policyDocument),
    ),
  );
  const response = yield* executeControlPlaneRequest("org policy", request);
  if (response.status < 200 || response.status >= 300) {
    const detail = yield* readApiErrorDetail(response);
    return yield* new PolicyControlPlaneRequestError({
      resource: "org policy",
      status: response.status,
      detail,
    });
  }
  yield* decodeJsonResponse("org policy", StoredOrgPolicySchema, response);
  return m(msg`Published org policy for "${{ orgId: input.conn.orgId }}".`);
});

export const saveControlPlaneSecretEffect = Effect.fn("PlanaPolicyAdmin.saveControlPlaneSecret")(
  function* (input: {
    readonly conn: ControlPlaneConnection;
    readonly scope: PolicyAdminScope;
    readonly name: string;
    readonly kind: "encrypted" | "reference";
    readonly value: string;
    readonly provider: string;
    readonly reference: string;
  }) {
    const apiUrl = yield* requireControlPlaneUrl(
      input.conn.apiUrl,
      msg("Policy API URL must use https:// before sending secrets."),
    );
    const encodedOrg = encodeURIComponent(resolvePolicyOrgId(input.conn));
    const scopedUserId = input.scope === "user" ? resolvePolicyUserId(input.conn) : null;
    const body =
      input.kind === "reference"
        ? {
            name: input.name,
            kind: "reference" as const,
            userId: scopedUserId,
            providerRef: {
              provider: input.provider.trim(),
              reference: input.reference.trim(),
            },
          }
        : {
            name: input.name,
            kind: "encrypted" as const,
            userId: scopedUserId,
            value: input.value,
          };
    const request = withControlPlaneHeaders(input.conn.adminToken)(
      HttpClientRequest.put(`${apiUrl}/v1/orgs/${encodedOrg}/secrets`).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    );
    const response = yield* executeControlPlaneRequest("secrets", request);
    if (response.status < 200 || response.status >= 300) {
      const detail = yield* readApiErrorDetail(response);
      return yield* new PolicyControlPlaneRequestError({
        resource: "secrets",
        status: response.status,
        detail,
      });
    }
    return (yield* decodeJsonResponse("secrets", PutSecretResponseSchema, response)).secret;
  },
);

export const deleteControlPlaneSecretEffect = Effect.fn(
  "PlanaPolicyAdmin.deleteControlPlaneSecret",
)(function* (input: {
  readonly conn: ControlPlaneConnection;
  readonly scope: PolicyAdminScope;
  readonly name: string;
}) {
  const apiUrl = yield* requireControlPlaneUrl(
    input.conn.apiUrl,
    msg("Policy API URL must use https:// before sending bearer tokens."),
  );
  const encodedOrg = encodeURIComponent(resolvePolicyOrgId(input.conn));
  const userQuery =
    input.scope === "user" ? `&userId=${encodeURIComponent(resolvePolicyUserId(input.conn))}` : "";
  const request = withControlPlaneHeaders(input.conn.adminToken)(
    HttpClientRequest.make("DELETE")(
      `${apiUrl}/v1/orgs/${encodedOrg}/secrets?name=${encodeURIComponent(input.name)}${userQuery}`,
    ),
  );
  const response = yield* executeControlPlaneRequest("secrets", request);
  if (response.status < 200 || response.status >= 300) {
    const detail = yield* readApiErrorDetail(response);
    return yield* new PolicyControlPlaneRequestError({
      resource: "secrets",
      status: response.status,
      detail,
    });
  }
  return (yield* decodeJsonResponse("secrets", DeleteSecretResponseSchema, response)).removed;
});
