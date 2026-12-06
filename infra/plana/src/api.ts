import { ManagedPolicyDocument, SecretReference, UiShell } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";
import * as OpenApi from "effect/http-api/OpenApi";

export class PolicyApiBadRequestError extends Schema.TaggedError<PolicyApiBadRequestError>()(
  "PolicyApiBadRequestError",
  { error: Schema.String },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return this.error;
  }
}

export class PolicyApiUnauthorizedError extends Schema.TaggedError<PolicyApiUnauthorizedError>()(
  "PolicyApiUnauthorizedError",
  { error: Schema.String },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return this.error;
  }
}

export class PolicyApiForbiddenError extends Schema.TaggedError<PolicyApiForbiddenError>()(
  "PolicyApiForbiddenError",
  { error: Schema.String },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return this.error;
  }
}

export class PolicyApiPreconditionFailedError extends Schema.TaggedError<PolicyApiPreconditionFailedError>()(
  "PolicyApiPreconditionFailedError",
  { error: Schema.String },
  { httpApiStatus: 412 },
) {
  override get message(): string {
    return this.error;
  }
}

export class PolicyApiInternalError extends Schema.TaggedError<PolicyApiInternalError>()(
  "PolicyApiInternalError",
  { error: Schema.String },
  { httpApiStatus: 500 },
) {
  override get message(): string {
    return this.error;
  }
}

export class PolicyApiServiceUnavailableError extends Schema.TaggedError<PolicyApiServiceUnavailableError>()(
  "PolicyApiServiceUnavailableError",
  { error: Schema.String },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return this.error;
  }
}

export class PolicyPrincipal extends Context.Service<
  PolicyPrincipal,
  {
    readonly level: "read" | "admin";
    readonly scopedOrgId: string | null;
    readonly identity: string;
    readonly actor: string;
  }
>()("t3code-plana-policy/api/PolicyPrincipal") {}

export class PolicyReadAuth extends HttpApiMiddleware.Service<
  PolicyReadAuth,
  { provides: PolicyPrincipal }
>()("PolicyReadAuth", {
  error: [PolicyApiUnauthorizedError, PolicyApiForbiddenError],
  security: { bearer: HttpApiSecurity.bearer },
}) {}

export class PolicyAdminAuth extends HttpApiMiddleware.Service<
  PolicyAdminAuth,
  { provides: PolicyPrincipal }
>()("PolicyAdminAuth", {
  error: [PolicyApiUnauthorizedError, PolicyApiForbiddenError],
  security: { bearer: HttpApiSecurity.bearer },
}) {}

export class PolicySchemaErrorTransform extends HttpApiMiddleware.Service<PolicySchemaErrorTransform>()(
  "PolicySchemaErrorTransform",
  {
    error: PolicyApiBadRequestError,
  },
) {}

const OrgParams = Schema.Struct({
  orgId: Schema.String,
});

const OrgUserParams = Schema.Struct({
  orgId: Schema.String,
  userId: Schema.String,
});

const PutSecretBodySchema = Schema.Union([
  Schema.Struct({
    name: Schema.String,
    kind: Schema.Literal("encrypted"),
    value: Schema.String.check(Schema.isMinLength(1)),
    userId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    name: Schema.String,
    kind: Schema.Literal("reference"),
    providerRef: SecretReference,
    userId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);

const HealthResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
});

const PolicyResponseHeaders = Schema.Struct({
  etag: Schema.String,
  "x-policy-version": Schema.String,
  "cache-control": Schema.String,
});

const PolicyNotModifiedHeaders = Schema.Struct({
  etag: Schema.String,
  "x-policy-version": Schema.String,
});

const StoredOrgPolicySchema = Schema.Struct({
  orgId: Schema.String,
  version: Schema.Number,
  etag: Schema.String,
  document: ManagedPolicyDocument,
  updatedBy: Schema.String,
  updatedAt: Schema.String,
});

const UserSettingsResponseSchema = Schema.Struct({
  orgId: Schema.String,
  userId: Schema.String,
  settings: Schema.Record(Schema.String, Schema.Unknown),
});

const EffectiveUserConfigSchema = Schema.Struct({
  orgId: Schema.String,
  userId: Schema.String,
  shell: UiShell,
  hiddenSurfaces: Schema.Array(Schema.String),
  settingsSectionAllowlist: Schema.NullOr(Schema.Array(Schema.String)),
  clientSettings: Schema.Record(Schema.String, Schema.Unknown),
  origins: Schema.Record(
    Schema.String,
    Schema.Struct({
      value: Schema.Unknown,
      origin: Schema.Literals(["builtin", "plana_default", "org_default", "user", "org_locked"]),
      locked: Schema.Boolean,
    }),
  ),
  policyVersion: Schema.NullOr(Schema.Number),
});

const SecretMetadataSchema = Schema.Struct({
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

const AuditLogEntrySchema = Schema.Struct({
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

const HealthGroup = HttpApiGroup.make("health")
  .add(
    HttpApiEndpoint.get("health", "/health", {
      success: HealthResponseSchema,
      error: PolicyApiServiceUnavailableError,
    }).annotate(OpenApi.Summary, "Check control plane and database liveness"),
  )
  .annotate(OpenApi.Description, "Service health and readiness.");

const PolicyReadGroup = HttpApiGroup.make("policyRead")
  .add(
    HttpApiEndpoint.get("getOrgPolicy", "/v1/orgs/:orgId/policy", {
      params: OrgParams,
      headers: Schema.Struct({
        "if-none-match": Schema.optional(Schema.String),
      }),
      success: [
        HttpApiSchema.WithHeaders(ManagedPolicyDocument, PolicyResponseHeaders),
        HttpApiSchema.WithHeaders(HttpApiSchema.Empty(304), PolicyNotModifiedHeaders),
      ],
      error: [HttpApiError.NotFoundNoContent, PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "Get organization policy document"),
    HttpApiEndpoint.get("getUserSettings", "/v1/orgs/:orgId/users/:userId/settings", {
      params: OrgUserParams,
      success: UserSettingsResponseSchema,
      error: [PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "Get synced user settings"),
    HttpApiEndpoint.get("getEffectiveConfig", "/v1/orgs/:orgId/effective/:userId", {
      params: OrgUserParams,
      success: EffectiveUserConfigSchema,
      error: [PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "Resolve effective user configuration"),
  )
  .middleware(PolicySchemaErrorTransform)
  .middleware(PolicyReadAuth)
  .annotate(OpenApi.Description, "Read-scoped organization policy and user configuration.");

const PolicyAdminGroup = HttpApiGroup.make("policyAdmin")
  .add(
    HttpApiEndpoint.put("putOrgPolicy", "/v1/orgs/:orgId/policy", {
      params: OrgParams,
      headers: Schema.Struct({
        "if-match": Schema.optional(Schema.String),
        "if-none-match": Schema.optional(Schema.String),
      }),
      payload: Schema.Unknown,
      success: HttpApiSchema.WithHeaders(StoredOrgPolicySchema, PolicyNotModifiedHeaders),
      error: [PolicyApiBadRequestError, PolicyApiPreconditionFailedError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "Create or update organization policy"),
    HttpApiEndpoint.put("putUserSettings", "/v1/orgs/:orgId/users/:userId/settings", {
      params: OrgUserParams,
      payload: Schema.Unknown,
      success: UserSettingsResponseSchema,
      error: [PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "Update synced user settings"),
    HttpApiEndpoint.get("listSecrets", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      query: Schema.Struct({
        userId: Schema.optional(Schema.String),
      }),
      success: Schema.Struct({
        secrets: Schema.Array(SecretMetadataSchema),
      }),
      error: [PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "List org or user scoped secret metadata"),
    HttpApiEndpoint.put("putSecret", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      query: Schema.Struct({
        userId: Schema.optional(Schema.String),
      }),
      payload: PutSecretBodySchema,
      success: Schema.Struct({
        secret: SecretMetadataSchema,
      }),
      error: [PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "Store or rotate an encrypted or referenced secret"),
    HttpApiEndpoint.delete("deleteSecret", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      query: Schema.Struct({
        name: Schema.optional(Schema.String),
        userId: Schema.optional(Schema.String),
      }),
      success: Schema.Struct({
        removed: Schema.Boolean,
      }),
      error: [PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "Delete an org or user scoped secret"),
    HttpApiEndpoint.get("listAuditLog", "/v1/orgs/:orgId/audit", {
      params: OrgParams,
      query: Schema.Struct({
        limit: Schema.optional(Schema.String),
      }),
      success: Schema.Struct({
        entries: Schema.Array(AuditLogEntrySchema),
      }),
      error: [PolicyApiBadRequestError, PolicyApiInternalError],
    }).annotate(OpenApi.Summary, "List organization audit log entries"),
  )
  .middleware(PolicySchemaErrorTransform)
  .middleware(PolicyAdminAuth)
  .annotate(
    OpenApi.Description,
    "Admin-scoped organization policy, secrets, and audit operations.",
  );

export const PlanaPolicyApi = HttpApi.make("PlanaPolicyApi")
  .add(HealthGroup, PolicyReadGroup, PolicyAdminGroup)
  .annotate(OpenApi.Title, "Plana Policy Control Plane API")
  .annotate(OpenApi.Version, "1.0.0")
  .annotate(
    OpenApi.Description,
    "Control plane for organization policies, synced user settings, effective previews, and write-only secrets.",
  );
