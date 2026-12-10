import { orgPolicyPath } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export type RelayHostPolicyResult =
  | {
      readonly _tag: "Loaded";
      readonly status: number;
      readonly body: string;
      readonly etag?: string;
    }
  | { readonly _tag: "NotModified"; readonly etag?: string }
  | { readonly _tag: "NotFound" };

export class RelayPolicyProxyError extends Schema.TaggedError<RelayPolicyProxyError>()(
  "RelayPolicyProxyError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class RelayPolicyProxy extends Context.Service<
  RelayPolicyProxy,
  {
    readonly getForUser: (input: {
      readonly userId: string;
      readonly selectedOrgId?: string | null | undefined;
      readonly ifNoneMatch?: string | undefined;
    }) => Effect.Effect<RelayHostPolicyResult, RelayPolicyProxyError>;
  }
>()("t3code-relay/environments/RelayPolicyProxy") {}

export const layerNoop = Layer.succeed(
  RelayPolicyProxy,
  RelayPolicyProxy.of({
    getForUser: Effect.fn("RelayPolicyProxy.getForUser")(() =>
      Effect.succeed({ _tag: "NotFound" as const }),
    ),
  }),
);

const OrgMembershipsSchema = Schema.fromJsonString(
  Schema.Struct({ organizationIds: Schema.Array(Schema.String.check(Schema.isNonEmpty())) }),
);
const decodeOrgMemberships = Schema.decodeUnknownExit(OrgMembershipsSchema);

/**
 * Live relay-vouched policy proxy: resolves `userId -> orgId`, authenticates over the private
 * `PlanaPolicyApi` Worker service binding with a static bearer token, and forwards the raw JSON
 * body, status, and `If-None-Match`/`ETag`/`304` headers without schema re-encoding.
 */
export const makeLive = (options: {
  readonly policyToken: Redacted.Redacted<string>;
  readonly policyBaseUrl: string;
  readonly policyClient: HttpClient.HttpClient;
  readonly resolveOrgId: (input: {
    readonly userId: string;
    readonly selectedOrgId?: string | null | undefined;
  }) => Effect.Effect<string | null, RelayPolicyProxyError>;
}): RelayPolicyProxy["Service"] =>
  RelayPolicyProxy.of({
    getForUser: Effect.fn("RelayPolicyProxy.getForUser")(function* ({
      userId,
      selectedOrgId,
      ifNoneMatch,
    }) {
      const orgId = yield* options.resolveOrgId({ userId, selectedOrgId });
      if (orgId === null) return { _tag: "NotFound" };

      const url = new URL(orgPolicyPath(orgId), options.policyBaseUrl).href;
      let request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bearerToken(Redacted.value(options.policyToken)),
      );
      if (ifNoneMatch !== undefined && ifNoneMatch.trim().length > 0) {
        request = HttpClientRequest.setHeader(request, "if-none-match", ifNoneMatch);
      }

      const response = yield* options.policyClient
        .execute(request)
        .pipe(
          Effect.mapError(
            (cause) =>
              new RelayPolicyProxyError({ reason: "policy service request failed", cause }),
          ),
        );
      const etag = response.headers.etag ?? undefined;
      if (response.status === 304) {
        return { _tag: "NotModified", ...(etag === undefined ? {} : { etag }) };
      }
      if (response.status === 404) {
        return { _tag: "NotFound" };
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* new RelayPolicyProxyError({
          reason: `policy service returned HTTP ${response.status}`,
        });
      }
      const body = yield* response.text.pipe(
        Effect.mapError(
          (cause) =>
            new RelayPolicyProxyError({ reason: "failed reading policy service response", cause }),
        ),
      );
      return {
        _tag: "Loaded",
        status: response.status,
        body,
        ...(etag === undefined ? {} : { etag }),
      };
    }),
  });

/** Fetches a user's current organization ids from the policy Worker, which holds Plana's accounts. */
export const makeOrgMembershipsResolver = (input: {
  readonly policyToken: Redacted.Redacted<string>;
  readonly policyBaseUrl: string;
  readonly policyClient: HttpClient.HttpClient;
}): ((userId: string) => Effect.Effect<ReadonlyArray<string>, RelayPolicyProxyError>) =>
  Effect.fn("RelayPolicyProxy.resolveOrgMemberships")(function* (userId: string) {
    const url = new URL(
      `/v1/internal/users/${encodeURIComponent(userId)}/organizations`,
      input.policyBaseUrl,
    ).href;
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
      HttpClientRequest.bearerToken(Redacted.value(input.policyToken)),
    );
    const response = yield* input.policyClient
      .execute(request)
      .pipe(
        Effect.mapError(
          (cause) => new RelayPolicyProxyError({ reason: "org membership lookup failed", cause }),
        ),
      );
    if (response.status === 404) return [];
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
    if (Exit.isFailure(decoded)) return [];
    return decoded.value.organizationIds;
  });
