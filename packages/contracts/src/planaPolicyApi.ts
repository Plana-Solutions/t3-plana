import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";

import { GuestShareId, ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";
import { GUEST_ROUTE_PREFIX } from "./guestShare.ts";
import { ManagedPolicyDocument } from "./managedPolicy.ts";

// Only on authenticated host policy responses, including 304. Never part of the stored policy.
export const PLANA_ANALYTICS_HEADER = "x-plana-analytics";
export const PLANA_REPORTING_HEADER = "x-plana-reporting-id";
export const HOST_POLICY_CAPABILITY_HEADERS = {
  agentTraces: "x-t3-agent-traces",
  traceHistory: "x-t3-trace-history",
  lockedModel: "x-t3-locked-model",
} as const;
export const HostPolicyRequestHeaders = {
  "if-none-match": Schema.optional(Schema.String),
  [HOST_POLICY_CAPABILITY_HEADERS.agentTraces]: Schema.optional(Schema.String),
  [HOST_POLICY_CAPABILITY_HEADERS.traceHistory]: Schema.optional(Schema.String),
  [HOST_POLICY_CAPABILITY_HEADERS.lockedModel]: Schema.optional(Schema.String),
};
const AnalyticsId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const PlanaAnalyticsContext = Schema.Struct({
  // PostHog uses UUID-shaped identifiers without RFC version or variant restrictions.
  surveyId: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu)),
  ),
  projectToken: Schema.String.check(Schema.isPattern(/^phc_[A-Za-z0-9_-]{16,128}$/u)),
  userId: AnalyticsId,
  organizationId: AnalyticsId,
  reportingId: Schema.optionalKey(AnalyticsId),
});
export type PlanaAnalyticsContext = typeof PlanaAnalyticsContext.Type;

export class PolicyBadRequest extends Schema.Error<PolicyBadRequest>("PolicyBadRequest")(
  { error: Schema.String },
  { httpApiStatus: 400 },
) {}
export class PolicyUnauthorized extends Schema.Error<PolicyUnauthorized>("PolicyUnauthorized")(
  { error: Schema.String },
  { httpApiStatus: 401 },
) {}
export class PolicyForbidden extends Schema.Error<PolicyForbidden>("PolicyForbidden")(
  { error: Schema.String },
  { httpApiStatus: 403 },
) {}
export class PolicyPreconditionFailed extends Schema.Error<PolicyPreconditionFailed>(
  "PolicyPreconditionFailed",
)({ error: Schema.String }, { httpApiStatus: 412 }) {}
export class PolicyInternalError extends Schema.Error<PolicyInternalError>("PolicyInternalError")(
  { error: Schema.String },
  { httpApiStatus: 500 },
) {}

export class PolicyActor extends Context.Service<PolicyActor, string>()(
  "@t3tools/contracts/planaPolicyApi/PolicyActor",
) {}
export class PolicyAccessLevel extends Context.Service<PolicyAccessLevel, "read" | "admin">()(
  "@t3tools/contracts/planaPolicyApi/PolicyAccessLevel",
) {}
export class PolicyOrgScoped extends Context.Service<PolicyOrgScoped, boolean>()(
  "@t3tools/contracts/planaPolicyApi/PolicyOrgScoped",
) {}

const orgAccess = {
  error: [PolicyBadRequest, PolicyUnauthorized, PolicyForbidden],
  security: { bearer: HttpApiSecurity.bearer },
} as const;

export class PolicyReadAccess extends HttpApiMiddleware.Service<
  PolicyReadAccess,
  { provides: PolicyActor | PolicyAccessLevel | PolicyOrgScoped }
>()("PolicyReadAccess", orgAccess) {}
export class PolicyAdminAccess extends HttpApiMiddleware.Service<
  PolicyAdminAccess,
  { provides: PolicyActor | PolicyAccessLevel | PolicyOrgScoped }
>()("PolicyAdminAccess", orgAccess) {}
export class PolicyRequestErrors extends HttpApiMiddleware.Service<PolicyRequestErrors>()(
  "PolicyRequestErrors",
  { error: PolicyBadRequest },
) {}

// Segments are inserted as-is so the policy Worker can pass `:param` route patterns; callers encode.
const orgPolicyPath = <S extends string>(orgSegment: S) => `/v1/orgs/${orgSegment}/policy` as const;
export const orgFilesPath = <S extends string>(orgSegment: S) =>
  `/v1/orgs/${orgSegment}/files` as const;
export const userInspectionPath = <S extends string>(userSegment: S) =>
  `/v1/internal/users/${userSegment}/inspection` as const;
export const userOrganizationsPath = <S extends string>(userSegment: S) =>
  `/v1/internal/users/${userSegment}/organizations` as const;

const StoredOrgPolicy = Schema.Struct({
  orgId: Schema.String,
  version: Schema.Number,
  etag: Schema.String,
  document: ManagedPolicyDocument,
  updatedBy: Schema.String,
  updatedAt: Schema.String,
});
export type StoredOrgPolicy = typeof StoredOrgPolicy.Type;

const AuditLogEntry = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  scope: Schema.String,
  action: Schema.String,
  key: Schema.String,
  actor: Schema.String,
  summary: Schema.String,
  createdAt: Schema.String,
});
export type AuditLogEntry = typeof AuditLogEntry.Type;

const OrgParams = { orgId: Schema.String };
const serviceErrors = [PolicyBadRequest, PolicyPreconditionFailed, PolicyInternalError];
const PolicyVersionHeaders = { etag: Schema.String, "x-policy-version": Schema.FiniteFromString };

const ReadHeaders = {
  ...PolicyVersionHeaders,
  [PLANA_REPORTING_HEADER]: Schema.optionalKey(AnalyticsId),
};

export const PolicyHttpApi = HttpApi.make("PlanaPolicyApi").add(
  HttpApiGroup.make("health").add(
    HttpApiEndpoint.get("health", "/health", { success: Schema.Struct({ ok: Schema.Boolean }) }),
  ),
  HttpApiGroup.make("orgs")
    .add(
      HttpApiEndpoint.get("getPolicy", orgPolicyPath(":orgId"), {
        params: OrgParams,
        headers: HostPolicyRequestHeaders,
        success: [
          HttpApiSchema.WithHeaders(ManagedPolicyDocument, {
            ...ReadHeaders,
            "cache-control": Schema.String,
          }),
          HttpApiSchema.WithHeaders(HttpApiSchema.Empty(304), ReadHeaders),
        ],
        error: serviceErrors,
      }).middleware(PolicyReadAccess),
      HttpApiEndpoint.put("putPolicy", orgPolicyPath(":orgId"), {
        params: OrgParams,
        headers: {
          "if-match": Schema.optional(Schema.String),
          "if-none-match": Schema.optional(Schema.String),
        },
        payload: Schema.Json,
        success: HttpApiSchema.WithHeaders(StoredOrgPolicy, PolicyVersionHeaders),
        error: serviceErrors,
      }).middleware(PolicyAdminAccess),
      HttpApiEndpoint.get("listAuditLog", "/v1/orgs/:orgId/audit", {
        params: OrgParams,
        query: { limit: Schema.optional(Schema.String) },
        success: Schema.Struct({ entries: Schema.Array(AuditLogEntry) }),
        error: serviceErrors,
      }).middleware(PolicyAdminAccess),
    )
    .middleware(PolicyRequestErrors),
);

export const isTemporaryPlanaUpload = (name: string) => /\.(?:part|tmp)$/iu.test(name.trimEnd());

export const PLANA_AUTH_BASE_PATH = "/api/plana-auth";
/** Better Auth's default, which the Plana auth server keeps. */
export const PLANA_MIN_PASSWORD_LENGTH = 8;
export const PLANA_SHARED_CHATS = `${PLANA_AUTH_BASE_PATH}/shared-chats` as const;
export const PlanaSharedChat = Schema.Struct({
  shareId: GuestShareId,
  title: Schema.String,
  owner: Schema.String,
});
export const OrganizationShareId = Schema.String.check(Schema.isPattern(/^org_[A-Za-z0-9_-]{22}$/));
const isOrganizationShareId = Schema.is(OrganizationShareId);
export const isOrganizationShare = (shareId: string): boolean => isOrganizationShareId(shareId);
export const guestRoute = (shareId: string, route: string) =>
  isOrganizationShare(shareId)
    ? PLANA_SHARED_CHATS + route.slice(GUEST_ROUTE_PREFIX.length)
    : route;

export const PlanaFeedbackInput = Schema.Struct({
  feedbackScope: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  answer: Schema.optionalKey(
    Schema.Struct({
      threadId: ThreadId,
      runId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      itemId: TurnItemId,
    }),
  ),
  submissionId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  category: Schema.Literals(["problem", "idea", "other"]),
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  page: Schema.Literals(["chat", "app", "settings", "dashboard"]),
  version: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
});
export type PlanaFeedbackInput = typeof PlanaFeedbackInput.Type;
