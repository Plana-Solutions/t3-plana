import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import {
  PlanaPolicyApi,
  PolicyAdminAuth,
  PolicyApiBadRequestError,
  PolicyApiForbiddenError,
  PolicyApiInternalError,
  PolicyApiPreconditionFailedError,
  PolicyApiServiceUnavailableError,
  PolicyApiUnauthorizedError,
  PolicyPrincipal,
  PolicyReadAuth,
  PolicySchemaErrorTransform,
} from "./api.ts";
import { PlanaCrypto } from "./crypto.ts";
import { PolicyControlPlane, type PolicyStoreError, type PutSecretInput } from "./service.ts";

interface OrgScopedTokens {
  readonly read?: Redacted.Redacted<string> | undefined;
  readonly admin?: Redacted.Redacted<string> | undefined;
}

export interface PolicyHttpAuthConfig {
  readonly adminToken: Redacted.Redacted<string>;
  readonly readToken?: Redacted.Redacted<string> | undefined;
  /** Per-org scoped tokens; a token listed here can only access its own `orgId`. */
  readonly orgTokens?: Readonly<Record<string, OrgScopedTokens>> | undefined;
  /** Explicit browser CORS allowlist; omits `Access-Control-Allow-Origin` for unlisted origins. */
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
}

interface AuthPrincipal {
  readonly level: "read" | "admin";
  readonly scopedOrgId: string | null;
  readonly identity: string;
}

const sanitizeActorLabel = (identity: string, raw: string | undefined): string => {
  const trimmed = raw
    ?.trim()
    .replace(/[^A-Za-z0-9_.@-]/g, "")
    .slice(0, 64);
  return trimmed ? `${identity}(${trimmed})` : identity;
};

const parseOptionalUserId = (
  raw: string | null | undefined,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } => {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false };
  return { ok: true, value: trimmed };
};

const requireNonBlankSegment = (
  value: string,
  label: string,
): Effect.Effect<string, PolicyApiBadRequestError> =>
  value.trim().length > 0
    ? Effect.succeed(value)
    : Effect.fail(new PolicyApiBadRequestError({ error: `Malformed ${label} path segment` }));

const hasMalformedPercentSegment = (url: string): boolean => {
  const queryStart = url.indexOf("?");
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart);
  if (!pathname.includes("%")) return false;
  for (const segment of pathname.split("/")) {
    if (!segment.includes("%")) continue;
    try {
      decodeURIComponent(segment);
    } catch {
      return true;
    }
  }
  return false;
};

const resolveAuthPrincipal = Effect.fn("PolicyHttp.resolveAuthPrincipal")(function* (
  token: string,
  auth: PolicyHttpAuthConfig,
  timingSafeEqual: (left: string, right: string) => Effect.Effect<boolean>,
): Effect.fn.Return<AuthPrincipal | null> {
  if (!token) return null;
  if (yield* timingSafeEqual(token, Redacted.value(auth.adminToken))) {
    return { level: "admin", scopedOrgId: null, identity: "super-admin" };
  }
  if (
    auth.readToken !== undefined &&
    (yield* timingSafeEqual(token, Redacted.value(auth.readToken)))
  ) {
    return { level: "read", scopedOrgId: null, identity: "read-token" };
  }
  if (auth.orgTokens !== undefined) {
    for (const [orgId, scoped] of Object.entries(auth.orgTokens)) {
      if (
        scoped.admin !== undefined &&
        (yield* timingSafeEqual(token, Redacted.value(scoped.admin)))
      ) {
        return { level: "admin", scopedOrgId: orgId, identity: `org-admin:${orgId}` };
      }
      if (
        scoped.read !== undefined &&
        (yield* timingSafeEqual(token, Redacted.value(scoped.read)))
      ) {
        return { level: "read", scopedOrgId: orgId, identity: `org-read:${orgId}` };
      }
    }
  }
  return null;
});

const makeBearerAuthenticator = (
  auth: PolicyHttpAuthConfig,
  requiredLevel: "read" | "admin",
  timingSafeEqual: (left: string, right: string) => Effect.Effect<boolean>,
) =>
  Effect.fn(`PolicyHttp.auth.${requiredLevel}`)(function* <E, R>(
    httpEffect: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      E,
      HttpServerRequest.HttpServerRequest | PolicyPrincipal | R
    >,
    { credential }: { readonly credential: Redacted.Redacted<string> },
  ) {
    const token = Redacted.value(credential).trim();
    const principal = yield* resolveAuthPrincipal(token, auth, timingSafeEqual);
    if (principal === null) {
      return yield* new PolicyApiUnauthorizedError({ error: "Unauthorized" });
    }
    const routeContext = yield* HttpRouter.RouteContext;
    const orgId = routeContext.params.orgId;
    if (
      (principal.scopedOrgId !== null && principal.scopedOrgId !== orgId) ||
      (requiredLevel === "admin" && principal.level !== "admin")
    ) {
      return yield* new PolicyApiForbiddenError({ error: "Forbidden" });
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    const actor = sanitizeActorLabel(principal.identity, request.headers["x-actor"]);
    return yield* httpEffect.pipe(Effect.provideService(PolicyPrincipal, { ...principal, actor }));
  });

const mapStoreError = <A, R>(
  effect: Effect.Effect<A, PolicyStoreError, R>,
): Effect.Effect<A, PolicyApiInternalError, R> =>
  effect.pipe(Effect.mapError((err) => new PolicyApiInternalError({ error: err.message })));

const layerHealthApi = HttpApiBuilder.group(
  PlanaPolicyApi,
  "health",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* PolicyControlPlane;
    return handlers.handle(
      "health",
      Effect.fn("PolicyHttp.health")(function* () {
        yield* service
          .healthCheck()
          .pipe(
            Effect.mapError((err) => new PolicyApiServiceUnavailableError({ error: err.message })),
          );
        return { ok: true };
      }),
    );
  }),
);

const layerPolicyReadApi = HttpApiBuilder.group(
  PlanaPolicyApi,
  "policyRead",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* PolicyControlPlane;
    return handlers
      .handle(
        "getOrgPolicy",
        Effect.fn("PolicyHttp.getOrgPolicy")(function* ({ params, headers }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const stored = yield* mapStoreError(service.getOrgPolicy(orgId));
          if (stored === null) {
            return yield* new HttpApiError.NotFound();
          }
          const ifNoneMatch = headers["if-none-match"];
          if (ifNoneMatch && ifNoneMatch.trim() === stored.etag) {
            return HttpApiSchema.withHeaders({
              body: undefined,
              headers: {
                etag: stored.etag,
                "x-policy-version": String(stored.version),
              },
            });
          }
          return HttpApiSchema.withHeaders({
            body: stored.document,
            headers: {
              etag: stored.etag,
              "x-policy-version": String(stored.version),
              "cache-control": "no-cache",
            },
          });
        }),
      )
      .handle(
        "getUserSettings",
        Effect.fn("PolicyHttp.getUserSettings")(function* ({ params }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const userId = yield* requireNonBlankSegment(params.userId, "userId");
          const settings = yield* mapStoreError(service.getUserSettings(orgId, userId));
          return { orgId, userId, settings: settings ?? {} };
        }),
      )
      .handle(
        "getEffectiveConfig",
        Effect.fn("PolicyHttp.getEffectiveConfig")(function* ({ params }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const userId = yield* requireNonBlankSegment(params.userId, "userId");
          return yield* mapStoreError(service.getEffectiveConfig(orgId, userId));
        }),
      );
  }),
);

const layerPolicyAdminApi = HttpApiBuilder.group(
  PlanaPolicyApi,
  "policyAdmin",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* PolicyControlPlane;
    return handlers
      .handle(
        "putOrgPolicy",
        Effect.fn("PolicyHttp.putOrgPolicy")(function* ({ params, headers, payload }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const { actor } = yield* PolicyPrincipal;
          const ifMatch = headers["if-match"]?.trim();
          const ifNoneMatch = headers["if-none-match"]?.trim();
          const expectedEtag =
            ifMatch && ifMatch.length > 0 ? ifMatch : ifNoneMatch === "*" ? null : undefined;
          const stored = yield* service
            .putOrgPolicy({ orgId, document: payload, actor, expectedEtag })
            .pipe(
              Effect.catchTags({
                PolicyValidationError: (err) =>
                  Effect.fail(new PolicyApiBadRequestError({ error: err.message })),
                PolicyConflictError: (err) =>
                  Effect.fail(new PolicyApiPreconditionFailedError({ error: err.message })),
                SecretCryptoError: (err) =>
                  Effect.fail(new PolicyApiInternalError({ error: err.message })),
                PolicyStoreError: (err) =>
                  Effect.fail(new PolicyApiInternalError({ error: err.message })),
              }),
            );
          return HttpApiSchema.withHeaders({
            body: stored,
            headers: {
              etag: stored.etag,
              "x-policy-version": String(stored.version),
            },
          });
        }),
      )
      .handle(
        "putUserSettings",
        Effect.fn("PolicyHttp.putUserSettings")(function* ({ params, payload }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const userId = yield* requireNonBlankSegment(params.userId, "userId");
          const { actor } = yield* PolicyPrincipal;
          const saved = yield* service
            .putUserSettings({ orgId, userId, settings: payload, actor })
            .pipe(
              Effect.catchTags({
                PolicyValidationError: (err) =>
                  Effect.fail(new PolicyApiBadRequestError({ error: err.message })),
                PolicyStoreError: (err) =>
                  Effect.fail(new PolicyApiInternalError({ error: err.message })),
              }),
            );
          return { orgId, userId, settings: saved };
        }),
      )
      .handle(
        "listSecrets",
        Effect.fn("PolicyHttp.listSecrets")(function* ({ params, query }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const queryUserId = parseOptionalUserId(query.userId);
          if (!queryUserId.ok) {
            return yield* new PolicyApiBadRequestError({
              error: "userId must be non-empty when specified",
            });
          }
          const secrets = yield* mapStoreError(service.listSecrets(orgId, queryUserId.value));
          return { secrets };
        }),
      )
      .handle(
        "putSecret",
        Effect.fn("PolicyHttp.putSecret")(function* ({ params, query, payload }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const { actor } = yield* PolicyPrincipal;
          const queryUserId = parseOptionalUserId(query.userId);
          if (!queryUserId.ok) {
            return yield* new PolicyApiBadRequestError({
              error: "userId must be non-empty when specified",
            });
          }
          const bodyUserId = parseOptionalUserId(payload.userId ?? queryUserId.value);
          if (!bodyUserId.ok) {
            return yield* new PolicyApiBadRequestError({
              error: "userId must be non-empty when specified",
            });
          }
          const input: PutSecretInput =
            payload.kind === "reference"
              ? {
                  orgId,
                  userId: bodyUserId.value,
                  name: payload.name,
                  kind: "reference",
                  providerRef: payload.providerRef,
                  actor,
                }
              : {
                  orgId,
                  userId: bodyUserId.value,
                  name: payload.name,
                  kind: "encrypted",
                  value: Redacted.make(payload.value),
                  actor,
                };
          const secret = yield* service.putSecret(input).pipe(
            Effect.catchTags({
              PolicyValidationError: (err) =>
                Effect.fail(new PolicyApiBadRequestError({ error: err.message })),
              SecretCryptoError: (err) =>
                Effect.fail(new PolicyApiInternalError({ error: err.message })),
              PolicyStoreError: (err) =>
                Effect.fail(new PolicyApiInternalError({ error: err.message })),
            }),
          );
          return { secret };
        }),
      )
      .handle(
        "deleteSecret",
        Effect.fn("PolicyHttp.deleteSecret")(function* ({ params, query }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const { actor } = yield* PolicyPrincipal;
          const queryUserId = parseOptionalUserId(query.userId);
          if (!queryUserId.ok) {
            return yield* new PolicyApiBadRequestError({
              error: "userId must be non-empty when specified",
            });
          }
          if (!query.name) {
            return yield* new PolicyApiBadRequestError({
              error: "name query parameter is required",
            });
          }
          const removed = yield* mapStoreError(
            service.deleteSecret({
              orgId,
              userId: queryUserId.value,
              name: query.name,
              actor,
            }),
          );
          return { removed };
        }),
      )
      .handle(
        "listAuditLog",
        Effect.fn("PolicyHttp.listAuditLog")(function* ({ params, query }) {
          const orgId = yield* requireNonBlankSegment(params.orgId, "orgId");
          const limit = Number(query.limit ?? 50);
          const entries = yield* mapStoreError(
            service.listAuditLog(orgId, Number.isFinite(limit) ? limit : 50),
          );
          return { entries };
        }),
      );
  }),
);

const layerSchemaErrorTransform = HttpApiMiddleware.layerSchemaErrorTransform(
  PolicySchemaErrorTransform,
  (schemaError, { endpoint }) =>
    Effect.fail(
      new PolicyApiBadRequestError({
        error:
          endpoint.identifier === "putSecret" && schemaError.kind === "Payload"
            ? 'Invalid secret payload: provide kind="encrypted" with non-empty value or kind="reference" with providerRef.'
            : schemaError.kind === "Payload"
              ? "Invalid JSON request body"
              : `Invalid request ${schemaError.kind.toLowerCase()}`,
      }),
    ),
);

const layerAuth = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    Layer.effect(
      PolicyReadAuth,
      Effect.gen(function* () {
        const crypto = yield* PlanaCrypto;
        return { bearer: makeBearerAuthenticator(auth, "read", crypto.timingSafeEqual) };
      }),
    ),
    Layer.effect(
      PolicyAdminAuth,
      Effect.gen(function* () {
        const crypto = yield* PlanaCrypto;
        return { bearer: makeBearerAuthenticator(auth, "admin", crypto.timingSafeEqual) };
      }),
    ),
  );

const layerGlobalMiddleware = (allowedOrigins: ReadonlyArray<string> | undefined) => {
  const allowedSet = new Set(allowedOrigins ?? []);
  const corsMiddleware = HttpMiddleware.cors({
    // Predicate preserves strict allowlist behavior even for 0 or 1 configured origins.
    allowedOrigins: (origin) => allowedSet.has(origin),
    allowedMethods: ["GET", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["authorization", "content-type", "if-match", "if-none-match", "x-actor"],
    exposedHeaders: ["etag", "x-policy-version"],
    maxAge: 86_400,
  });

  return HttpRouter.middleware(
    (httpEffect) =>
      corsMiddleware(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (hasMalformedPercentSegment(request.url)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "Malformed URI path segment" },
              { status: 400 },
            );
          }
          return yield* httpEffect;
        }),
      ),
    { global: true },
  );
};

const layerNotFoundRoute = HttpRouter.add(
  "*",
  "/*",
  HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 }),
);

/** Allow org/user identifiers above find-my-way's 100-char default param limit. */
export const POLICY_ROUTER_CONFIG_OPTIONS = { maxParamLength: 512 } as const;
export const POLICY_ROUTER_CONFIG = Layer.succeed(
  HttpRouter.RouterConfig,
  POLICY_ROUTER_CONFIG_OPTIONS,
);

/** Declarative `HttpApi` router layer for org policies (ETag/304), user settings, effective previews, and secrets. */
export const makePolicyRouterLayer = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(PlanaPolicyApi).pipe(
      Layer.provide(
        Layer.mergeAll(layerHealthApi, layerPolicyReadApi, layerPolicyAdminApi).pipe(
          Layer.provideMerge(layerAuth(auth)),
          Layer.provideMerge(layerSchemaErrorTransform),
        ),
      ),
    ),
    layerNotFoundRoute,
    layerGlobalMiddleware(auth.allowedOrigins),
  );
