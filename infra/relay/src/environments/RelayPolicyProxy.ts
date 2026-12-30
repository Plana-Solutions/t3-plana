import { hashTelemetryId, planaOrganizationId } from "@t3tools/shared/telemetryId";
import {
  PLANA_REPORTING_HEADER,
  ManagedPolicyDocument,
  orgPolicyPath,
  PlanaAnalyticsContext,
} from "@t3tools/contracts";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export type RelayHostPolicyResult = (
  | { readonly _tag: "Loaded"; readonly document: ManagedPolicyDocument; readonly etag?: string }
  | { readonly _tag: "NotModified"; readonly etag?: string }
  | { readonly _tag: "NotFound" }
) & { readonly analytics?: PlanaAnalyticsContext };

export class RelayPolicyProxyError extends Schema.TaggedError<RelayPolicyProxyError>()(
  "RelayPolicyProxyError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

interface HostPolicyRequest {
  readonly userId: string;
  readonly ifNoneMatch?: string | undefined;
  readonly agentTraces?: boolean;
  readonly traceHistory?: boolean;
  readonly supportsLockedModel?: boolean;
}

export class RelayPolicyProxy extends Context.Service<
  RelayPolicyProxy,
  {
    readonly getForUser: (
      input: HostPolicyRequest,
    ) => Effect.Effect<RelayHostPolicyResult, RelayPolicyProxyError>;
    readonly invalidate: (userId: string) => Effect.Effect<void>;
    readonly canInspect: (userId: string) => Effect.Effect<boolean>;
  }
>()("t3code-relay/environments/RelayPolicyProxy") {}

export const layerNoop = Layer.succeed(
  RelayPolicyProxy,
  RelayPolicyProxy.of({
    getForUser: Effect.fn("RelayPolicyProxy.getForUser")(() =>
      Effect.succeed({ _tag: "NotFound" as const }),
    ),
    invalidate: Effect.fn("RelayPolicyProxy.invalidate")(() => Effect.void),
    canInspect: Effect.fn("RelayPolicyProxy.canInspect")(() => Effect.succeed(false)),
  }),
);

const isSurveyId = Schema.is(PlanaAnalyticsContext.fields.surveyId);
const isAnalyticsContext = Schema.is(PlanaAnalyticsContext);
const OrgMemberships = Schema.Struct({
  organizationIds: Schema.Array(Schema.NonEmptyString),
  membership: Schema.optionalKey(
    Schema.Struct({
      id: Schema.NonEmptyString,
      organizationId: Schema.NonEmptyString,
      joinedAt: Schema.Finite,
    }),
  ),
});
const decodeOrgMemberships = Schema.decodeUnknownExit(Schema.fromJsonString(OrgMemberships));
const decodePolicyDocument = Schema.decodeUnknownExit(
  Schema.fromJsonString(ManagedPolicyDocument),
  { onExcessProperty: "error" },
);

const decodeInspection = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Struct({ inspect: Schema.Boolean })),
);

const ORG_CACHE_TTL_MS = 30_000;
const INSPECTION_LOOKUP_TIMEOUT = "2 seconds";

const executePolicyGet = Effect.fn("RelayPolicyProxy.executePolicyGet")((
  client: HttpClient.HttpClient,
  url: string,
  bearer: string,
  failLabel: string,
  host: Omit<HostPolicyRequest, "userId"> = {},
) => {
  const { ifNoneMatch, agentTraces, traceHistory, supportsLockedModel } = host;
  let req = HttpClientRequest.get(url).pipe(
    HttpClientRequest.setHeader("accept", "application/json"),
    HttpClientRequest.bearerToken(bearer),
  );
  if (agentTraces) req = HttpClientRequest.setHeader(req, "x-t3-agent-traces", "1");
  if (agentTraces && traceHistory)
    req = HttpClientRequest.setHeader(req, "x-t3-trace-history", "1");
  if (supportsLockedModel) req = HttpClientRequest.setHeader(req, "x-t3-locked-model", "1");
  if (ifNoneMatch?.trim()) req = HttpClientRequest.setHeader(req, "if-none-match", ifNoneMatch);
  return client
    .execute(req)
    .pipe(Effect.mapError((cause) => new RelayPolicyProxyError({ reason: failLabel, cause })));
});

export const makeLive = (options: {
  readonly surveyId?: string | undefined;
  readonly projectToken?: Redacted.Redacted<string> | undefined;
  readonly policySigningKey: Redacted.Redacted<string>;
  readonly policyBaseUrl: string;
  readonly policyClient: HttpClient.HttpClient;
  readonly resolveOrgId: (userId: string) => Effect.Effect<string | null, RelayPolicyProxyError>;
}): RelayPolicyProxy["Service"] => {
  const surveyId = options.surveyId?.trim();
  const orgCache = new Map<string, { readonly orgId: string | null; readonly expiresAt: number }>();

  const cachedOrgId = Effect.fn("RelayPolicyProxy.resolveOrgId")(function* (userId: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = orgCache.get(userId);
    if (cached && cached.expiresAt > now) return cached.orgId;
    const orgId = yield* options.resolveOrgId(userId);
    orgCache.set(userId, { orgId, expiresAt: now + ORG_CACHE_TTL_MS });
    return orgId;
  });

  return RelayPolicyProxy.of({
    getForUser: Effect.fn("RelayPolicyProxy.getForUser")(function* (input) {
      const { userId } = input;
      const orgId = yield* cachedOrgId(userId);
      if (orgId === null) return { _tag: "NotFound" };
      const token = yield* signPolicyReadToken(options.policySigningKey, { orgId, userId });
      const response = yield* executePolicyGet(
        options.policyClient,
        new URL(orgPolicyPath(orgId), options.policyBaseUrl).href,
        token,
        "policy service request failed",
        input,
      );
      const etag = response.headers.etag ?? undefined;
      const reportingId = response.headers[PLANA_REPORTING_HEADER];
      const context = options.projectToken && {
        ...(surveyId && isSurveyId(surveyId) ? { surveyId } : {}),
        projectToken: Redacted.value(options.projectToken).trim(),
        userId: hashTelemetryId(`plana:user:${userId}`),
        organizationId: planaOrganizationId(orgId),
        ...(reportingId !== undefined && { reportingId }),
      };
      const metadata = {
        ...(etag ? { etag } : {}),
        ...(isAnalyticsContext(context) ? { analytics: context } : {}),
      };
      if (response.status === 304) return { _tag: "NotModified", ...metadata };
      if (response.status === 404) return { _tag: "NotFound" };
      if (response.status < 200 || response.status >= 300) {
        return yield* new RelayPolicyProxyError({
          reason: `policy service returned HTTP ${response.status}`,
        });
      }
      const bodyText = yield* response.text.pipe(
        Effect.mapError(
          (cause) =>
            new RelayPolicyProxyError({ reason: "failed reading policy service response", cause }),
        ),
      );
      const decoded = decodePolicyDocument(bodyText);
      if (Exit.isFailure(decoded)) {
        return yield* new RelayPolicyProxyError({
          reason: "policy service returned invalid ManagedPolicyDocument",
          cause: decoded.cause,
        });
      }
      return { _tag: "Loaded", document: decoded.value, ...metadata };
    }),
    invalidate: Effect.fn("RelayPolicyProxy.invalidate")((userId) =>
      Effect.sync(() => {
        orgCache.delete(userId);
      }),
    ),
    canInspect: Effect.fn("RelayPolicyProxy.canInspect")(
      function* (userId: string) {
        const response = yield* executePolicyGet(
          options.policyClient,
          new URL(
            `/v1/internal/users/${encodeURIComponent(userId)}/inspection`,
            options.policyBaseUrl,
          ).href,
          Redacted.value(options.policySigningKey),
          "inspection lookup failed",
        );
        if (response.status !== 200) {
          return yield* new RelayPolicyProxyError({
            reason: `inspection lookup returned HTTP ${response.status}`,
          });
        }
        const decoded = decodeInspection(yield* response.text);
        return Exit.isSuccess(decoded) && decoded.value.inspect;
      },
      Effect.timeout(INSPECTION_LOOKUP_TIMEOUT),
      Effect.catch((error) =>
        Effect.logWarning("Inspection policy unavailable", { error: error.message }).pipe(
          Effect.as(false),
        ),
      ),
      Effect.catchDefect((defect) =>
        Effect.logWarning("Inspection policy unavailable", { defect }).pipe(Effect.as(false)),
      ),
    ),
  });
};

export class PolicyBinding extends Context.Service<
  PolicyBinding,
  {
    readonly client: Option.Option<HttpClient.HttpClient>;
    readonly options:
      | {
          surveyId?: string | undefined;
          projectToken: Redacted.Redacted<string> | undefined;
          policySigningKey: Redacted.Redacted<string>;
          policyBaseUrl: string;
          policyClient: HttpClient.HttpClient;
          resolveMemberships: ReturnType<typeof makeOrgMembershipsResolver>;
        }
      | undefined;
  }
>()("t3code-relay/environments/RelayPolicyProxy/PolicyBinding") {}

export const makeOrgResolver = (
  resolveMemberships: ReturnType<typeof makeOrgMembershipsResolver>,
  readSelected: (userId: string) => Effect.Effect<string | null>,
) =>
  Effect.fn("RelaySandboxes.resolveOrgId")(function* (userId: string) {
    const { organizationIds } = yield* resolveMemberships(userId);
    const first = organizationIds[0] ?? null;
    if (organizationIds.length <= 1) return first;
    const selected = yield* readSelected(userId);
    return selected !== null && organizationIds.includes(selected) ? selected : first;
  });

export const makeOrgMembershipsResolver = (input: {
  readonly policyToken: Redacted.Redacted<string>;
  readonly policyBaseUrl: string;
  readonly policyClient: HttpClient.HttpClient;
}): ((userId: string) => Effect.Effect<typeof OrgMemberships.Type, RelayPolicyProxyError>) =>
  Effect.fn("RelayPolicyProxy.resolveOrgMemberships")(function* (userId: string) {
    const response = yield* executePolicyGet(
      input.policyClient,
      new URL(`/v1/internal/users/${encodeURIComponent(userId)}/organizations`, input.policyBaseUrl)
        .href,
      Redacted.value(input.policyToken),
      "org membership lookup failed",
    );
    if (response.status === 404) return { organizationIds: [] };
    if (response.status < 200 || response.status >= 300) {
      return yield* new RelayPolicyProxyError({
        reason: `org membership lookup returned HTTP ${response.status}`,
      });
    }
    const text = yield* response.text.pipe(
      Effect.mapError(
        (cause) => new RelayPolicyProxyError({ reason: "failed reading org memberships", cause }),
      ),
    );
    const decoded = decodeOrgMemberships(text);
    return Exit.isFailure(decoded) ? { organizationIds: [] } : decoded.value;
  });
