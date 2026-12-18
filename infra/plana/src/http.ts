import * as Context from "effect/Context";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { ProjectSlug, type SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import {
  isTemporaryPlanaUpload,
  PLANA_REPORTING_HEADER,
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
import { isOrgAdminRole, primaryRole } from "@t3tools/shared/planaRoles";
import {
  orgProjectsPrefix,
  projectFilesPrefix,
  projectFileKey,
  projectOutputsPrefix,
  verifyProjectFilesToken,
} from "./projectFiles.ts";
import {
  type BackupEnvironmentStatus,
  type BackupIdentity,
  tokensEqual,
  verifySandboxBackupToken,
} from "./sandboxBackup.ts";
import * as PolicyControlPlane from "./service.ts";

const SandboxUser = Context.Reference<string | null>("Plana/SandboxUser", {
  defaultValue: () => null,
});
type ReadPolicyOverlay = (input: {
  readonly orgId: string;
  readonly document: ManagedPolicyDocument;
  readonly orgScoped: boolean;
  readonly sandboxUser?: string;
  readonly agentTraces: boolean;
  readonly traceHistory: boolean;
  readonly supportsLockedModel: boolean;
}) => Effect.Effect<{ readonly document: ManagedPolicyDocument; readonly reportingId?: string }>;

export interface PolicyHttpR2Config {
  readonly tokenKey: Redacted.Redacted<string>;
  readonly getParentCredentials: Effect.Effect<Cloudflare.R2.S3CredentialsValue>;
  readonly verifyEnvironmentActive: (
    identity: BackupIdentity,
  ) => Effect.Effect<BackupEnvironmentStatus>;
}

export interface OrgScopedTokens {
  readonly read?: Redacted.Redacted<string> | undefined;
  readonly admin?: Redacted.Redacted<string> | undefined;
}

export interface PolicyHttpAuthConfig {
  readonly verifyPlanaToken: PlanaTokenVerifier;
  readonly resolveUserOrgRole?:
    | ((input: { readonly userId: string; readonly orgId: string }) => Effect.Effect<string | null>)
    | undefined;
  readonly listUserOrganizations?:
    | ((
        userId: string,
      ) => Effect.Effect<ReadonlyArray<{ id: string; organizationId: string; joinedAt: number }>>)
    | undefined;
  readonly policySigningKey?: Redacted.Redacted<string> | undefined;
  readonly canInspect?: (userId: string) => Effect.Effect<boolean>;
  readonly readToken?: Redacted.Redacted<string> | undefined;
  readonly orgTokens?: Readonly<Record<string, OrgScopedTokens>> | undefined;
  readonly overlayReadPolicy?: ReadPolicyOverlay | undefined;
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

const NO_STORE = { "cache-control": "private, no-store" } as const;
const decodeProjectSlug = Schema.decodeUnknownOption(ProjectSlug);
const stripBearer = (header: string | undefined) => header?.replace(/^Bearer\s+/i, "").trim() ?? "";
// Cloudflare weakens the ETag of a response it compresses, so browsers send our tag back as W/"…".
const opaqueEtag = (header: string | undefined) => header?.trim().replace(/^W\/(?=")/, "");

// Any origin, like the relay: desktop strips its `Origin` on remote requests.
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
  readonly level: "none" | "read" | "admin";
  readonly scopedOrgId: string | null;
  readonly sandboxUser?: string;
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
        sandboxUser: verified.userId,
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
  // Require both signed JWT role and live D1 membership so demoted/removed admins lose access immediately.
  if (claims.orgId === null || !isOrgAdminRole(claims.orgRole)) {
    return { level: "none", scopedOrgId: claims.orgId, identity };
  }
  const liveRole = auth.resolveUserOrgRole
    ? yield* auth.resolveUserOrgRole({ userId: claims.userId, orgId: claims.orgId })
    : claims.orgRole;
  return {
    level: isOrgAdminRole(liveRole) ? "admin" : "none",
    scopedOrgId: claims.orgId,
    identity,
  };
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
    if (!orgId?.trim() || orgId.length > 128) {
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
      Effect.provideService(SandboxUser, principal.sandboxUser ?? null),
      Effect.provideService(PolicyOrgScoped, principal.scopedOrgId !== null),
    );
  }),
});

const layerRequestErrors = HttpApiMiddleware.layerSchemaErrorTransform(
  PolicyRequestErrors,
  (error) =>
    Effect.fail(
      error.kind === "Payload"
        ? new PolicyBadRequest({ error: "Invalid JSON request body" })
        : error,
    ),
);

const toHttpError = (
  error:
    | PolicyControlPlane.PolicyValidationError
    | PolicyControlPlane.PolicyConflictError
    | PolicyControlPlane.PolicyStoreError,
) =>
  error._tag === "PolicyValidationError"
    ? Effect.fail(new PolicyBadRequest({ error: error.message }))
    : error._tag === "PolicyConflictError"
      ? Effect.fail(new PolicyPreconditionFailed({ error: error.message }))
      : Effect.logError(error).pipe(
          Effect.andThen(Effect.fail(new PolicyInternalError({ error: error.message }))),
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
            const user = yield* SandboxUser;
            const { document, reportingId } =
              accessLevel === "read" && overlayReadPolicy
                ? yield* overlayReadPolicy({
                    orgId: params.orgId,
                    document: stored.document,
                    orgScoped,
                    ...(user ? { sandboxUser: user } : {}),
                    agentTraces: headers["x-t3-agent-traces"] === "1",
                    traceHistory: headers["x-t3-trace-history"] === "1",
                    supportsLockedModel: headers["x-t3-locked-model"] === "1",
                  })
                : { document: stored.document, reportingId: undefined };
            const etag =
              document === stored.document
                ? stored.etag
                : yield* PolicyControlPlane.computePolicyEtag(document);
            const versionHeaders = {
              etag,
              "x-policy-version": stored.version,
              ...(orgScoped && reportingId && { [PLANA_REPORTING_HEADER]: reportingId }),
            };
            if (opaqueEtag(headers["if-none-match"]) === etag) {
              return HttpApiSchema.withHeaders({ body: undefined, headers: versionHeaders });
            }
            return HttpApiSchema.withHeaders({
              body: document,
              headers: { ...versionHeaders, ...NO_STORE },
            });
          }),
        )
        .handle(
          "putPolicy",
          Effect.fn("PolicyHttp.putPolicy")(function* ({ params, headers, payload }) {
            const ifMatch = headers["if-match"];
            const expectedEtag =
              ifMatch !== undefined
                ? ifMatch.trim() === "*"
                  ? "*"
                  : (opaqueEtag(ifMatch) ?? "")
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
            return {
              entries: yield* service
                .listAuditLog(params.orgId, Number.isFinite(limit) ? limit : undefined)
                .pipe(Effect.catch(toHttpError)),
            };
          }),
        );
    }),
  );

type R2Grant = {
  readonly prefix: string;
  readonly scope: "object-read-only" | "object-read-write";
};

const issueGrant = Effect.fn("PolicyHttp.issueGrant")(
  function* (parent: Cloudflare.R2.S3CredentialsValue, { prefix, scope }: R2Grant) {
    const grant = yield* Cloudflare.R2.signTempCredentials(parent, { prefix, permission: scope });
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
      { headers: NO_STORE },
    );
  },
  Effect.catchTags({
    "Cloudflare.R2.InvalidTempCredentialsRequest": () =>
      Effect.succeed(HttpServerResponse.empty({ status: 503 })),
  }),
);

const backupRoute = (config: PolicyHttpAuthConfig["backup"]) =>
  HttpRouter.add(
    "GET",
    "/v1/sandbox-backup-credentials",
    Effect.gen(function* () {
      if (!config) return HttpServerResponse.text("backups are not configured", { status: 503 });
      const request = yield* HttpServerRequest.HttpServerRequest;
      const identity = yield* verifySandboxBackupToken(
        config.tokenKey,
        request.headers.authorization ?? "",
      );
      if (!identity) return HttpServerResponse.text("unknown sandbox", { status: 403 });
      if (typeof config.verifyEnvironmentActive !== "function") {
        return HttpServerResponse.text("backup authorization is not configured", { status: 503 });
      }
      const status = yield* config.verifyEnvironmentActive(identity);
      if (status === "revoked") {
        return HttpServerResponse.text("sandbox backup access revoked", { status: 403 });
      }
      if (status === "unavailable") {
        return HttpServerResponse.text("backup authorization unavailable", { status: 503 });
      }
      return yield* issueGrant(yield* config.getParentCredentials, {
        prefix: `${identity.environmentId}/`,
        scope: "object-read-write",
      });
    }),
  );

const projectFilesRoute = (
  path: HttpRouter.PathInput,
  auth: PolicyHttpAuthConfig,
  grant: (
    orgId: string,
    params: Readonly<Record<string, string | undefined>>,
  ) => R2Grant | undefined,
) =>
  HttpRouter.add(
    "GET",
    path,
    Effect.gen(function* () {
      const config = auth.projectFiles;
      if (!config)
        return HttpServerResponse.text("project files are not configured", { status: 503 });
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = stripBearer(request.headers.authorization);
      const identity = token ? yield* verifyProjectFilesToken(config.tokenKey, token) : undefined;
      if (!identity) return HttpServerResponse.text("unknown sandbox", { status: 401 });
      if (auth.resolveUserOrgRole && (yield* auth.resolveUserOrgRole(identity)) === null) {
        return HttpServerResponse.text("not a member of this organization", { status: 403 });
      }
      const { params } = yield* HttpRouter.RouteContext;
      const granted = grant(identity.orgId, params);
      if (!granted) return HttpServerResponse.text("invalid project slug", { status: 400 });
      const credentials = config.buckets.get(identity.orgId);
      const s3 = credentials
        ? yield* credentials
        : config.resolve && auth.resolveUserOrgRole
          ? yield* config.resolve(identity.orgId).pipe(Effect.orElseSucceed(() => null))
          : undefined;
      // A 403 unmounts active outputs. Keep valid grants on a temporary vault outage.
      if (s3 === null) {
        return HttpServerResponse.text("file credentials unavailable", { status: 503 });
      }
      if (!s3)
        return HttpServerResponse.text("organization files are not provisioned", { status: 403 });
      return yield* issueGrant(s3, granted);
    }),
  );

const fromRelay = Effect.fn("PolicyHttp.fromRelay")(function* (auth: PolicyHttpAuthConfig) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = stripBearer(request.headers.authorization);
  return (
    !!auth.policySigningKey &&
    !!token &&
    (yield* tokensEqual(token, Redacted.value(auth.policySigningKey)))
  );
});

const unauthorized = HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });

const layerUserInspectionRoute = (auth: PolicyHttpAuthConfig) =>
  HttpRouter.add(
    "GET",
    "/v1/internal/users/:userId/inspection",
    Effect.gen(function* () {
      if (!(yield* fromRelay(auth))) return unauthorized;
      const { params } = yield* HttpRouter.RouteContext;
      const inspect = auth.canInspect ? yield* auth.canInspect(params.userId ?? "") : false;
      return HttpServerResponse.jsonUnsafe({ inspect }, { headers: NO_STORE });
    }),
  );

const layerUserOrganizationsRoute = (auth: PolicyHttpAuthConfig) =>
  HttpRouter.add(
    "GET",
    "/v1/internal/users/:userId/organizations",
    Effect.gen(function* () {
      if (!(yield* fromRelay(auth))) return unauthorized;
      if (!auth.listUserOrganizations) {
        return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
      }
      const { params } = yield* HttpRouter.RouteContext;
      const members = yield* auth.listUserOrganizations(params.userId ?? "");
      const organizationIds = members.map((member) => member.organizationId);
      const membership = members.length === 1 ? members[0] : undefined;
      return HttpServerResponse.jsonUnsafe({ organizationIds, membership }, { headers: NO_STORE });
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
        isTemporaryPlanaUpload(path) ||
        path.split("/").some((part) => !part || part.startsWith(".")) ||
        /[\\\p{Cc}]/u.test(path)
      )
        return HttpServerResponse.empty({ status: 400 });
      const key = projectFileKey(orgId, undefined, path);
      if (new TextEncoder().encode(key).length > 1024)
        return HttpServerResponse.empty({ status: 400 });
      const length = Number(request.headers["content-length"]);
      if (!Number.isSafeInteger(length) || length < 0)
        return HttpServerResponse.empty({ status: 411 });
      if (length > 100_000_000) return HttpServerResponse.empty({ status: 413 });
      const source = request.source;
      if (!(source instanceof Request)) return HttpServerResponse.empty({ status: 500 });
      return HttpServerResponse.empty({ status: yield* upload(orgId, key, source.body) });
    }),
  );

export const layer = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(PolicyHttpApi).pipe(
      Layer.provide([
        HttpApiBuilder.group(PolicyHttpApi, "health", (h) =>
          h.handle("health", () => Effect.succeed({ ok: true })),
        ),
        layerOrgsApi(auth.overlayReadPolicy).pipe(
          Layer.provide([
            Layer.mergeAll(
              Layer.succeed(PolicyReadAccess, makeOrgAccess(auth, "read")),
              Layer.succeed(PolicyAdminAccess, makeOrgAccess(auth, "admin")),
            ),
            layerRequestErrors,
          ]),
        ),
      ]),
      Layer.provide([Http.Platform, layerCors]),
    ),
    backupRoute(auth.backup),
    projectFilesRoute("/v1/project-files/r2-credentials", auth, (orgId) => ({
      prefix: orgProjectsPrefix(orgId),
      scope: "object-read-only",
    })),
    projectFilesRoute("/v1/project-files/files/r2-credentials", auth, (orgId) => ({
      prefix: projectFilesPrefix(orgId),
      scope: "object-read-only",
    })),
    projectFilesRoute("/v1/project-files/outputs/r2-credentials", auth, (orgId) => ({
      prefix: projectOutputsPrefix(orgId),
      scope: "object-read-write",
    })),
    projectFilesRoute("/v1/project-files/:slug/outputs/r2-credentials", auth, (orgId, params) =>
      Option.match(decodeProjectSlug(params.slug), {
        onNone: () => undefined,
        onSome: (slug) => ({
          prefix: projectOutputsPrefix(orgId, slug),
          scope: "object-read-write",
        }),
      }),
    ),
    uploadSource(auth),
    layerUserOrganizationsRoute(auth),
    layerUserInspectionRoute(auth),
    layerNotFoundRoute,
  );
