import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { ProjectSlug, type SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import {
  PolicyAccessLevel,
  PolicyActor,
  PolicyAdminAccess,
  PolicyBadRequest,
  PolicyForbidden,
  PolicyHttpApi,
  PolicyInternalError,
  PolicyOrgScoped,
  PolicyPreconditionFailed,
  PolicyReadAccess,
  PolicyRequestErrors,
  PolicyUnauthorized,
} from "@t3tools/contracts";
import { verifyPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Http from "alchemy/Http";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import type { PlanaTokenVerifier } from "./auth/planaToken.ts";
import { isOrgAdminRole, primaryRole } from "./auth/roles.ts";
import {
  orgProjectsPrefix,
  projectFilesPrefix,
  projectFileKey,
  projectOutputsPrefix,
  verifyProjectFilesToken,
} from "./projectFiles.ts";
import { verifySandboxBackupToken } from "./sandboxBackup.ts";
import * as PolicyControlPlane from "./service.ts";

type ReadPolicyOverlay = (input: {
  readonly orgId: string;
  readonly document: ManagedPolicyDocument;
  /** False for the legacy static read token, which reads every organization and so gets none's credentials. */
  readonly orgScoped: boolean;
}) => Effect.Effect<ManagedPolicyDocument>;

/** An R2 bucket whose prefix-scoped credentials sandboxes fetch with an HMAC token. */
export interface PolicyHttpR2Config {
  readonly tokenKey: Redacted.Redacted<string>;
  readonly getParentCredentials: Effect.Effect<Cloudflare.R2.S3CredentialsValue>;
}

export interface OrgScopedTokens {
  readonly read?: Redacted.Redacted<string> | undefined;
  readonly admin?: Redacted.Redacted<string> | undefined;
}

export interface PolicyHttpAuthConfig {
  /** Verifies a signed-in user's Plana token; an organization admin may manage that organization. */
  readonly verifyPlanaToken: PlanaTokenVerifier;
  /**
   * Live membership role lookup for `(userId, orgId)`. When provided, Plana JWTs are checked
   * against current membership so a demoted or removed admin loses policy access immediately
   * instead of keeping admin access until the JWT expires. The same check applies to signed
   * sandbox policy reads and project file grants.
   */
  readonly resolveUserOrgRole?:
    | ((input: { readonly userId: string; readonly orgId: string }) => Effect.Effect<string | null>)
    | undefined;
  /** The organizations a user belongs to, for the relay's `policySigningKey`. */
  readonly listUserOrganizations?:
    | ((userId: string) => Effect.Effect<ReadonlyArray<string>>)
    | undefined;
  /** Shared HMAC key for verifying per-org/per-user sandbox policy tokens minted by the relay. */
  readonly policySigningKey?: Redacted.Redacted<string> | undefined;
  /** Static token with read access to every organization's policy (`PLANA_POLICY_READ_TOKEN`). */
  readonly readToken?: Redacted.Redacted<string> | undefined;
  /** Per-organization read/admin tokens (`PLANA_POLICY_ORG_TOKENS`). */
  readonly orgTokens?: Readonly<Record<string, OrgScopedTokens>> | undefined;
  /**
   * Optional policy overlay applied only to read-level callers (sandboxes), never to org admins.
   * Keeps platform-managed gateway routing/tokens out of the admin UI and stored org documents.
   */
  readonly overlayReadPolicy?: ReadPolicyOverlay | undefined;
  /** Enables `GET /v1/sandbox-backup-credentials` for sandbox boot restores/backups. */
  readonly backup?: PolicyHttpR2Config | undefined;
  /** Enables `/v1/project-files/*` for sandboxes' project-files mounts. */
  readonly projectFiles?:
    | {
        readonly tokenKey: Redacted.Redacted<string>;
        readonly resolve?: (
          orgId: string,
        ) => Effect.Effect<Cloudflare.R2.S3CredentialsValue | undefined, "unavailable">;
        readonly buckets: ReadonlyMap<string, Effect.Effect<Cloudflare.R2.S3CredentialsValue>>;
        readonly upload?: (
          orgId: string,
          key: string,
          body: ReadableStream<Uint8Array> | null,
        ) => Effect.Effect<number>;
      }
    | undefined;
}

const encoder = new TextEncoder();

const tokensEqual = Effect.fn("PolicyHttp.tokensEqual")(function* (left: string, right: string) {
  const [leftDigest, rightDigest] = yield* Effect.promise(() =>
    Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(left)),
      crypto.subtle.digest("SHA-256", encoder.encode(right)),
    ]),
  );
  const a = new Uint8Array(leftDigest);
  const b = new Uint8Array(rightDigest);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
});

// Any origin, like the relay: every route needs a bearer token and none reads cookies. Desktop
// strips its `Origin` on remote requests, so an origin allowlist would refuse it.
const layerCors = HttpRouter.middleware(
  HttpMiddleware.cors({
    allowedMethods: ["GET", "PUT", "OPTIONS"],
    allowedHeaders: [
      "authorization",
      "b3",
      "content-type",
      "if-match",
      "if-none-match",
      "traceparent",
      "x-actor",
    ],
    exposedHeaders: ["etag", "x-policy-version"],
    maxAge: 86_400,
  }),
  { global: true },
);

const layerNotFoundRoute = HttpRouter.add(
  "*",
  "/*",
  HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 }),
);

interface AuthPrincipal {
  /** "none": a real user who is not an admin of the organization in their token. */
  readonly level: "none" | "read" | "admin";
  readonly scopedOrgId: string | null;
  readonly identity: string;
}

const resolveAuthPrincipal = Effect.fn("PolicyHttp.resolveAuthPrincipal")(function* (
  token: string,
  auth: PolicyHttpAuthConfig,
): Effect.fn.Return<AuthPrincipal | null> {
  if (!token) return null;
  if (auth.policySigningKey !== undefined) {
    const verified = yield* verifyPolicyReadToken(auth.policySigningKey, token);
    if (verified !== undefined) {
      const removed =
        auth.resolveUserOrgRole !== undefined &&
        (yield* auth.resolveUserOrgRole(verified)) === null;
      return {
        level: removed ? "none" : "read",
        scopedOrgId: verified.orgId,
        identity: `sandbox-policy:${verified.orgId}:${verified.userId}`,
      };
    }
  }
  if (auth.readToken !== undefined && (yield* tokensEqual(token, Redacted.value(auth.readToken)))) {
    return { level: "read", scopedOrgId: null, identity: "read-token" };
  }
  for (const [orgId, scoped] of Object.entries(auth.orgTokens ?? {})) {
    if (scoped.admin !== undefined && (yield* tokensEqual(token, Redacted.value(scoped.admin)))) {
      return { level: "admin", scopedOrgId: orgId, identity: `org-admin:${orgId}` };
    }
    if (scoped.read !== undefined && (yield* tokensEqual(token, Redacted.value(scoped.read)))) {
      return { level: "read", scopedOrgId: orgId, identity: `org-read:${orgId}` };
    }
  }
  const claims = yield* auth
    .verifyPlanaToken(token)
    .pipe(Effect.catchTags({ PlanaTokenRejected: () => Effect.succeed(null) }));
  if (claims === null) return null;
  const identity = `user:${claims.userId}`;
  // The organization comes from the token, never from the request, so an admin of one
  // organization cannot reach another by changing the URL. Require both the signed JWT role
  // (so a pre-promotion member JWT is never elevated) and the live D1 membership role when
  // wired (so a demoted or removed admin is rejected immediately).
  if (claims.orgId === null || !isOrgAdminRole(claims.orgRole)) {
    return { level: "none", scopedOrgId: claims.orgId, identity };
  }
  const liveRole =
    auth.resolveUserOrgRole !== undefined
      ? yield* auth.resolveUserOrgRole({ userId: claims.userId, orgId: claims.orgId })
      : claims.orgRole;
  return isOrgAdminRole(liveRole)
    ? { level: "admin", scopedOrgId: claims.orgId, identity }
    : { level: "none", scopedOrgId: claims.orgId, identity };
});

const sanitizeActorLabel = (identity: string, raw: string | undefined): string => {
  const trimmed = raw
    ?.trim()
    .replace(/[^A-Za-z0-9_.@-]/g, "")
    .slice(0, 64);
  return trimmed ? `${identity}(${trimmed})` : identity;
};

const makeOrgAccess = (auth: PolicyHttpAuthConfig, level: PolicyAccessLevel["Service"]) => ({
  bearer: Effect.fn("PolicyHttp.orgAccess")(function* <A, E, R>(
    httpEffect: Effect.Effect<A, E, R>,
    { credential }: { readonly credential: Redacted.Redacted<string> },
  ) {
    const { params } = yield* HttpRouter.RouteContext;
    const orgId = params.orgId;
    if (orgId === undefined || orgId.trim().length === 0 || orgId.length > 128) {
      return yield* new PolicyBadRequest({ error: "Malformed orgId path segment" });
    }
    const principal = yield* resolveAuthPrincipal(Redacted.value(credential).trim(), auth);
    if (principal === null) return yield* new PolicyUnauthorized({ error: "Unauthorized" });
    if (
      principal.level === "none" ||
      (level === "admin" && principal.level !== "admin") ||
      (principal.scopedOrgId !== null && principal.scopedOrgId !== orgId)
    ) {
      return yield* new PolicyForbidden({ error: "Forbidden" });
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* httpEffect.pipe(
      Effect.provideService(
        PolicyActor,
        sanitizeActorLabel(principal.identity, request.headers["x-actor"]),
      ),
      Effect.provideService(PolicyAccessLevel, principal.level),
      Effect.provideService(PolicyOrgScoped, principal.scopedOrgId !== null),
    );
  }),
});

const layerOrgAccess = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    Layer.succeed(PolicyReadAccess, makeOrgAccess(auth, "read")),
    Layer.succeed(PolicyAdminAccess, makeOrgAccess(auth, "admin")),
  );

const INVALID_JSON = "Invalid JSON request body";

const layerRequestErrors = HttpApiMiddleware.layerSchemaErrorTransform(
  PolicyRequestErrors,
  (error) => {
    if (error.kind !== "Payload") return Effect.fail(error);
    return Effect.fail(new PolicyBadRequest({ error: INVALID_JSON }));
  },
);

// Cloudflare weakens the ETag of a response it compresses, so browsers send our tag back as W/"…".
const opaqueEtag = (header: string | undefined) => header?.trim().replace(/^W\/(?=")/, "");

const toHttpError = (
  error:
    | PolicyControlPlane.PolicyValidationError
    | PolicyControlPlane.PolicyConflictError
    | PolicyControlPlane.PolicyStoreError,
) => {
  switch (error._tag) {
    case "PolicyValidationError":
      return Effect.fail(new PolicyBadRequest({ error: error.message }));
    case "PolicyConflictError":
      return Effect.fail(new PolicyPreconditionFailed({ error: error.message }));
    default:
      // The 500 body says only what failed; the log keeps the cause.
      return Effect.logError(error).pipe(
        Effect.andThen(Effect.fail(new PolicyInternalError({ error: error.message }))),
      );
  }
};

const layerHealthApi = HttpApiBuilder.group(PolicyHttpApi, "health", (handlers) =>
  handlers.handle("health", () => Effect.succeed({ ok: true })),
);

const layerOrgsApi = (overlayReadPolicy?: ReadPolicyOverlay) =>
  HttpApiBuilder.group(
    PolicyHttpApi,
    "orgs",
    Effect.fnUntraced(function* (handlers) {
      const service = yield* PolicyControlPlane.PolicyControlPlane;
      return handlers
        .handle(
          "getPolicy",
          Effect.fn("PolicyHttp.getPolicy")(function* ({ params, headers }) {
            const stored = yield* service
              .getOrgPolicy(params.orgId)
              .pipe(Effect.catch(toHttpError));
            const accessLevel = yield* PolicyAccessLevel;
            const orgScoped = yield* PolicyOrgScoped;
            const document =
              accessLevel === "read" && overlayReadPolicy !== undefined
                ? yield* overlayReadPolicy({
                    orgId: params.orgId,
                    document: stored.document,
                    orgScoped,
                  })
                : stored.document;
            const etag =
              document === stored.document
                ? stored.etag
                : yield* PolicyControlPlane.computePolicyEtag(document);
            const versionHeaders = { etag, "x-policy-version": stored.version };
            if (opaqueEtag(headers["if-none-match"]) === etag) {
              return HttpApiSchema.withHeaders({ body: undefined, headers: versionHeaders });
            }
            return HttpApiSchema.withHeaders({
              body: document,
              headers: { ...versionHeaders, "cache-control": "private, no-store" },
            });
          }),
        )
        .handle(
          "putPolicy",
          Effect.fn("PolicyHttp.putPolicy")(function* ({ params, headers, payload }) {
            const expectedEtag =
              headers["if-match"] !== undefined
                ? headers["if-match"].trim() === "*"
                  ? "*"
                  : (opaqueEtag(headers["if-match"]) ?? "")
                : headers["if-none-match"]?.trim() === "*"
                  ? null
                  : undefined;
            const stored = yield* service
              .putOrgPolicy({
                orgId: params.orgId,
                document: payload,
                actor: yield* PolicyActor,
                expectedEtag,
              })
              .pipe(Effect.catch(toHttpError));
            return HttpApiSchema.withHeaders({
              body: stored,
              headers: { etag: stored.etag, "x-policy-version": stored.version },
            });
          }),
        )
        .handle(
          "listAuditLog",
          Effect.fn("PolicyHttp.listAuditLog")(function* ({ params, query }) {
            const limit = query.limit?.trim() ? Number(query.limit) : Number.NaN;
            const entries = yield* service
              .listAuditLog(params.orgId, Number.isFinite(limit) ? limit : undefined)
              .pipe(Effect.catch(toHttpError));
            return { entries };
          }),
        );
    }),
  );

const r2CredentialsResponse = Effect.fn("PolicyHttp.r2CredentialsResponse")(
  function* (
    parent: Cloudflare.R2.S3CredentialsValue,
    prefix: string,
    permission: "object-read-only" | "object-read-write",
  ) {
    const grant = yield* Cloudflare.R2.signTempCredentials(parent, { prefix, permission });
    return yield* HttpServerResponse.json(
      {
        AccessKeyId: grant.accessKeyId,
        SecretAccessKey: Redacted.value(grant.secretAccessKey),
        Token: Redacted.value(grant.sessionToken),
        Expiration: grant.expiresAt,
        Bucket: grant.bucketName,
        Endpoint: grant.endpoint,
        Prefix: prefix,
      } satisfies SandboxBackupCredentials,
      {
        headers: { "cache-control": "private, no-store" },
      },
    );
  },
  Effect.catchTags({
    "Cloudflare.R2.InvalidTempCredentialsRequest": () =>
      Effect.succeed(HttpServerResponse.empty({ status: 503 })),
  }),
);

/** Serves R2 prefix-scoped credentials for sandbox boot restores and Litestream backups. */
const layerSandboxBackupCredentialsRoute = (backup: PolicyHttpR2Config | undefined) =>
  HttpRouter.add(
    "GET",
    "/v1/sandbox-backup-credentials",
    Effect.gen(function* () {
      if (backup === undefined) {
        return HttpServerResponse.text("backups are not configured", { status: 503 });
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const environmentId = yield* verifySandboxBackupToken(
        backup.tokenKey,
        request.headers.authorization ?? "",
      );
      if (environmentId === undefined) {
        return HttpServerResponse.text("unknown sandbox", { status: 403 });
      }
      const s3 = yield* backup.getParentCredentials;
      return yield* r2CredentialsResponse(s3, `${environmentId}/`, "object-read-write");
    }),
  );

const decodeProjectSlug = Schema.decodeUnknownOption(ProjectSlug);

/**
 * Credentials for a sandbox's org: read-only over every project, or read-write over one
 * project's `outputs/`. AWS container-credential clients send the token without `Bearer`.
 */
const projectFilesCredentialsRoute = (
  path: HttpRouter.PathInput,
  config: PolicyHttpAuthConfig["projectFiles"],
  resolveUserOrgRole: PolicyHttpAuthConfig["resolveUserOrgRole"],
  grant: (
    orgId: string,
    params: Readonly<Record<string, string | undefined>>,
  ) =>
    | { readonly prefix: string; readonly scope: "object-read-only" | "object-read-write" }
    | undefined,
) =>
  HttpRouter.add(
    "GET",
    path,
    Effect.gen(function* () {
      if (config === undefined) {
        return HttpServerResponse.text("project files are not configured", { status: 503 });
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = (request.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
      const identity =
        token.length === 0 ? undefined : yield* verifyProjectFilesToken(config.tokenKey, token);
      if (identity === undefined) {
        return HttpServerResponse.text("unknown sandbox", { status: 401 });
      }
      if (
        resolveUserOrgRole !== undefined &&
        (yield* resolveUserOrgRole({ userId: identity.userId, orgId: identity.orgId })) === null
      ) {
        return HttpServerResponse.text("not a member of this organization", { status: 403 });
      }
      const { params } = yield* HttpRouter.RouteContext;
      const granted = grant(identity.orgId, params);
      if (granted === undefined) {
        return HttpServerResponse.text("invalid project slug", { status: 400 });
      }
      const credentials = config.buckets.get(identity.orgId);
      const s3 = credentials
        ? yield* credentials
        : config.resolve && resolveUserOrgRole
          ? yield* config.resolve(identity.orgId).pipe(Effect.orElseSucceed(() => null))
          : undefined;
      // A 403 unmounts active outputs. Keep valid grants on a temporary vault outage.
      if (s3 === null) {
        return HttpServerResponse.text("file credentials unavailable", { status: 503 });
      }
      if (!s3) {
        return HttpServerResponse.text("organization files are not provisioned", { status: 403 });
      }
      return yield* r2CredentialsResponse(s3, granted.prefix, granted.scope);
    }),
  );

const uploadSource = (auth: PolicyHttpAuthConfig) =>
  HttpRouter.add(
    "PUT",
    "/v1/orgs/:orgId/files",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { params } = yield* HttpRouter.RouteContext;
      const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
      if (!token) return HttpServerResponse.empty({ status: 401 });
      const claims = yield* auth
        .verifyPlanaToken(token)
        .pipe(Effect.catchTags({ PlanaTokenRejected: () => Effect.succeed(null) }));
      if (!claims) return HttpServerResponse.empty({ status: 401 });
      const { orgId, userId } = claims;
      if (
        !orgId ||
        orgId !== params.orgId ||
        claims.orgRole === null ||
        !auth.resolveUserOrgRole ||
        primaryRole(yield* auth.resolveUserOrgRole({ userId, orgId })) === null
      ) {
        return HttpServerResponse.empty({ status: 403 });
      }
      const upload = auth.projectFiles?.upload;
      if (!upload) return HttpServerResponse.empty({ status: 503 });
      const url = new URL(request.url, "https://policy.plana.local");
      const path = url.searchParams.get("path")?.normalize("NFC");
      if (
        !path ||
        path.split("/").some((part) => !part || part.startsWith(".")) ||
        /[\\\p{Cc}]/u.test(path)
      )
        return HttpServerResponse.empty({ status: 400 });
      const key = projectFileKey(orgId, undefined, path);
      if (encoder.encode(key).length > 1024) return HttpServerResponse.empty({ status: 400 });
      const length = Number(request.headers["content-length"]);
      if (!Number.isSafeInteger(length) || length < 0)
        return HttpServerResponse.empty({ status: 411 });
      if (length > 100_000_000) return HttpServerResponse.empty({ status: 413 });
      const source = request.source;
      if (!(source instanceof Request)) return HttpServerResponse.empty({ status: 500 });
      return HttpServerResponse.empty({ status: yield* upload(orgId, key, source.body) });
    }),
  );

const layerProjectFilesRoutes = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    projectFilesCredentialsRoute(
      "/v1/project-files/r2-credentials",
      auth.projectFiles,
      auth.resolveUserOrgRole,
      (orgId) => ({ prefix: orgProjectsPrefix(orgId), scope: "object-read-only" }),
    ),
    projectFilesCredentialsRoute(
      "/v1/project-files/files/r2-credentials",
      auth.projectFiles,
      auth.resolveUserOrgRole,
      (orgId) => ({ prefix: projectFilesPrefix(orgId), scope: "object-read-only" }),
    ),
    projectFilesCredentialsRoute(
      "/v1/project-files/outputs/r2-credentials",
      auth.projectFiles,
      auth.resolveUserOrgRole,
      (orgId) => ({ prefix: projectOutputsPrefix(orgId), scope: "object-read-write" }),
    ),
    // Any member of the org may write any of its projects' `outputs/`; `files/` stays read-only.
    projectFilesCredentialsRoute(
      "/v1/project-files/:slug/outputs/r2-credentials",
      auth.projectFiles,
      auth.resolveUserOrgRole,
      (orgId, params) =>
        Option.match(decodeProjectSlug(params.slug), {
          onNone: () => undefined,
          onSome: (slug) => ({
            prefix: projectOutputsPrefix(orgId, slug),
            scope: "object-read-write",
          }),
        }),
    ),
  );

/** Lets the relay check a user's current organizations when it vouches for their sandbox. */
const layerUserOrganizationsRoute = (auth: PolicyHttpAuthConfig) =>
  HttpRouter.add(
    "GET",
    "/v1/internal/users/:userId/organizations",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = request.headers.authorization?.replace(/^Bearer\s+/i, "").trim() ?? "";
      if (
        auth.policySigningKey === undefined ||
        token.length === 0 ||
        !(yield* tokensEqual(token, Redacted.value(auth.policySigningKey)))
      ) {
        return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
      }
      if (auth.listUserOrganizations === undefined) {
        return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
      }
      const { params } = yield* HttpRouter.RouteContext;
      const userId = params.userId ?? "";
      const organizationIds = yield* auth.listUserOrganizations(userId);
      return HttpServerResponse.jsonUnsafe(
        { organizationIds },
        { headers: { "cache-control": "private, no-store" } },
      );
    }),
  );

/** The policy service's routes, CORS, and fallback 404, ready for `HttpRouter.toHttpEffect`. */
export const layer = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(PolicyHttpApi).pipe(
      Layer.provide([
        layerHealthApi,
        layerOrgsApi(auth.overlayReadPolicy).pipe(
          Layer.provide([layerOrgAccess(auth), layerRequestErrors]),
        ),
      ]),
      Layer.provide([Http.Platform, layerCors]),
    ),
    layerSandboxBackupCredentialsRoute(auth.backup),
    layerProjectFilesRoutes(auth),
    uploadSource(auth),
    layerUserOrganizationsRoute(auth),
    layerNotFoundRoute,
  );
