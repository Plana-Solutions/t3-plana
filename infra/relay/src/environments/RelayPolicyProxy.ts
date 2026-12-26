import {
  HOST_POLICY_CAPABILITY_HEADERS,
  ManagedPolicyDocument,
  PolicyHttpApi,
  userInspectionPath,
  userOrganizationsPath,
} from "@t3tools/contracts";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export type RelayHostPolicyResult =
  | { readonly _tag: "Loaded"; readonly document: ManagedPolicyDocument; readonly etag?: string }
  | { readonly _tag: "NotModified"; readonly etag?: string }
  | { readonly _tag: "NotFound" };

export class RelayPolicyProxyError extends Schema.TaggedError<RelayPolicyProxyError>()(
  "RelayPolicyProxyError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

interface HostPolicyRequest {
  readonly environmentId: string;
  readonly userId: string;
  readonly ifNoneMatch?: string | undefined;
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

const OrgMemberships = Schema.Struct({
  organizationIds: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(1)),
  membership: Schema.optionalKey(
    Schema.Struct({
      id: Schema.NonEmptyString,
      organizationId: Schema.NonEmptyString,
      joinedAt: Schema.Finite,
    }),
  ),
});
const decodeOrgMemberships = HttpClientResponse.schemaBodyJson(OrgMemberships);
const decodeInspection = HttpClientResponse.schemaBodyJson(
  Schema.Struct({ inspect: Schema.Boolean }),
);
const StrictPolicyHttpApi = PolicyHttpApi.annotate(HttpApi.SuccessParseOptions, {
  onExcessProperty: "error",
});

const ORG_CACHE_TTL = "30 seconds";
const ORG_CACHE_CAPACITY = 10_000;
const INSPECTION_LOOKUP_TIMEOUT = "2 seconds";

const executeInternalGet = Effect.fn("RelayPolicyProxy.executeInternalGet")(
  (client: HttpClient.HttpClient, url: string, bearer: string, failLabel: string) =>
    client
      .execute(
        HttpClientRequest.get(url).pipe(
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.bearerToken(bearer),
        ),
      )
      .pipe(Effect.mapError((cause) => new RelayPolicyProxyError({ reason: failLabel, cause }))),
);

export const makeLive = Effect.fn("RelayPolicyProxy.makeLive")(function* (options: {
  readonly policySigningKey: Redacted.Redacted<string>;
  readonly policyBaseUrl: string;
  readonly policyClient: HttpClient.HttpClient;
  readonly resolveOrgId: (userId: string) => Effect.Effect<string | null, RelayPolicyProxyError>;
}) {
  const orgCache = yield* Cache.makeWith(options.resolveOrgId, {
    capacity: ORG_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isFailure(exit) ? Duration.zero : ORG_CACHE_TTL),
  });

  return RelayPolicyProxy.of({
    getForUser: Effect.fn("RelayPolicyProxy.getForUser")(function* (input) {
      const { userId, ifNoneMatch, supportsLockedModel } = input;
      const orgId = yield* Cache.get(orgCache, userId);
      if (orgId === null) return { _tag: "NotFound" };
      const token = yield* signPolicyReadToken(options.policySigningKey, {
        orgId,
        userId,
        environmentId: input.environmentId,
      });
      const getPolicy = yield* HttpApiClient.endpoint(StrictPolicyHttpApi, {
        group: "orgs",
        endpoint: "getPolicy",
        httpClient: HttpClient.mapRequest(
          options.policyClient,
          HttpClientRequest.bearerToken(token),
        ),
        baseUrl: options.policyBaseUrl,
      });
      const response = yield* getPolicy({
        params: { orgId },
        headers: {
          "if-none-match": ifNoneMatch?.trim() ? ifNoneMatch : undefined,
          [HOST_POLICY_CAPABILITY_HEADERS.lockedModel]: supportsLockedModel ? "1" : undefined,
        },
      }).pipe(
        Effect.mapError(
          (cause) => new RelayPolicyProxyError({ reason: "policy service request failed", cause }),
        ),
      );
      const { etag } = response.headers;
      const metadata = etag ? { etag } : {};
      if (response.body === undefined) return { _tag: "NotModified", ...metadata };
      return { _tag: "Loaded", document: response.body, ...metadata };
    }),
    invalidate: Effect.fn("RelayPolicyProxy.invalidate")((userId) =>
      Cache.invalidate(orgCache, userId),
    ),
    canInspect: Effect.fn("RelayPolicyProxy.canInspect")(
      function* (userId: string) {
        const response = yield* executeInternalGet(
          options.policyClient,
          new URL(userInspectionPath(encodeURIComponent(userId)), options.policyBaseUrl).href,
          Redacted.value(options.policySigningKey),
          "inspection lookup failed",
        );
        if (response.status !== 200) {
          return yield* new RelayPolicyProxyError({
            reason: `inspection lookup returned HTTP ${response.status}`,
          });
        }
        return (yield* decodeInspection(response)).inspect;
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
});

export class PolicyBinding extends Context.Service<
  PolicyBinding,
  {
    readonly client: Option.Option<HttpClient.HttpClient>;
    readonly options:
      | (Omit<Parameters<typeof makeLive>[0], "resolveOrgId"> & {
          readonly resolveMemberships: ReturnType<typeof makeOrgMembershipsResolver>;
        })
      | undefined;
  }
>()("t3code-relay/environments/RelayPolicyProxy/PolicyBinding") {}

export const makeOrgMembershipsResolver = (input: {
  readonly policyToken: Redacted.Redacted<string>;
  readonly policyBaseUrl: string;
  readonly policyClient: HttpClient.HttpClient;
}): ((userId: string) => Effect.Effect<typeof OrgMemberships.Type, RelayPolicyProxyError>) =>
  Effect.fn("RelayPolicyProxy.resolveOrgMemberships")(function* (userId: string) {
    const response = yield* executeInternalGet(
      input.policyClient,
      new URL(userOrganizationsPath(encodeURIComponent(userId)), input.policyBaseUrl).href,
      Redacted.value(input.policyToken),
      "org membership lookup failed",
    );
    if (response.status === 404) return { organizationIds: [] };
    if (response.status < 200 || response.status >= 300) {
      return yield* new RelayPolicyProxyError({
        reason: `org membership lookup returned HTTP ${response.status}`,
      });
    }
    return yield* decodeOrgMemberships(response).pipe(
      Effect.map((result) =>
        result.membership && result.membership.organizationId !== result.organizationIds[0]
          ? { organizationIds: [] }
          : result,
      ),
      Effect.catchIf(
        (error) => Schema.isSchemaError(error) || error.reason.cause instanceof SyntaxError,
        () => Effect.succeed({ organizationIds: [] }),
      ),
      Effect.mapError(
        (cause) => new RelayPolicyProxyError({ reason: "failed reading org memberships", cause }),
      ),
    );
  });
