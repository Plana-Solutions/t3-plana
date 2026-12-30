import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpClient, McpProtocol } from "effect/ai";
import * as Clock from "effect/Clock";

import * as OAuth from "oauth4webapi";

import { orgPrefix } from "../projectFiles.ts";
import {
  ConsentChallenge,
  FileKey,
  VerificationBlock,
  type Executor,
  type ProvisioningConfig,
  type OutcomeProfile,
  type Template,
  type Stage,
  type Storage,
} from "./model.ts";
import { reconcileExecutor, validateNextOrigin } from "./executor.ts";
import { verifyAccess } from "./storage.ts";

const response = Schema.decodeUnknownEffect(
  Schema.Struct({
    status: Schema.Literal("completed"),
    execution: Schema.Struct({
      ok: Schema.Literal(true),
      value: Schema.Struct({
        ok: Schema.Boolean,
        value: Schema.optional(Schema.Unknown),
        error: Schema.optional(Schema.Struct({ kind: Schema.String })),
      }),
    }),
  }),
);
const files = Schema.decodeUnknownEffect(
  Schema.Struct({ configured: Schema.Literal(true), items: Schema.Array(Schema.Unknown) }),
);
const cases = Schema.decodeUnknownEffect(Schema.Struct({ items: Schema.Array(Schema.Unknown) }));
const signed = Schema.decodeUnknownOption(Schema.Struct({ url: Schema.String }));
const decodeChallenge = Schema.decodeUnknownEffect(ConsentChallenge);

export const matchesReader = (orgId: string, storage: Storage | null, value: unknown) => {
  const sign = signed(value);
  if (!storage || sign._tag === "None") return false;
  const url = URL.parse(sign.value.url);
  const { account, bucket, reader } = storage;
  return (
    !!url &&
    url.origin === "https://" + account + ".eu.r2.cloudflarestorage.com" &&
    url.pathname === "/" + bucket + "/" + orgPrefix(orgId) + "files/plana-verification" &&
    url.searchParams.get("X-Amz-Credential")?.split("/")[0] === reader
  );
};

const isMunicipalResult = Schema.is(Schema.Struct({ municipality: Schema.String }));
const isMunicipalSearch = Schema.is(
  Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })) }),
);
const decodeIdentity = Schema.decodeUnknownEffect(
  Schema.Struct({ app: Schema.NonEmptyString, publicKey: FileKey }),
);
interface VerificationInput {
  readonly orgId: string;
  readonly storage: Storage;
  readonly app: string;
  readonly reporting: boolean;
  readonly template: Template | null;
  readonly bindKey: (key: string) => Effect.Effect<boolean, never, Alchemy.RuntimeContext>;
}

const appOnly = Schema.is(
  Schema.Struct({
    ui: Schema.Struct({
      resourceUri: Schema.NonEmptyString,
      visibility: Schema.Tuple([Schema.Literal("app")]),
    }),
  }),
);
const isVerificationBlock = Schema.is(VerificationBlock);
const probe = Effect.fn("Provisioning.probe")(function* (
  url: string,
  access: string,
  slug: string,
  input: VerificationInput,
) {
  const client = yield* McpClient.make({ name: "plana-verification", version: "1" }).pipe(
    Effect.provideServiceEffect(
      McpClient.Transport,
      McpClient.http({
        url,
        protocol: McpProtocol.v2025_11_25,
        headers: { authorization: "Bearer " + access },
      }),
    ),
  );
  const tools = yield* client.listTools({ timeout: "20 seconds" });
  if (input.reporting) {
    for (const name of ["assessments.list", "assessments.save", "assessments.recordOutcome"]) {
      const scoped = tools.find((t) => t.name === slug + "." + name);
      if (!scoped || !appOnly(scoped._meta))
        return yield* Effect.fail("Missing app-only assessment tool");
    }
  }
  const tool = tools.find((t) => t.name === "call");
  if (!tool) return yield* Effect.fail("Missing call tool");
  const call = Effect.fn("Provisioning.probeTool")(function* (
    path: string,
    args: Record<string, string> = {},
  ) {
    const out = yield* client.callTool(
      { tool, arguments: { calls: { path, input: args } } },
      { timeout: "20 seconds" },
    );
    const result = yield* response(out.structuredContent);
    return result.execution.value;
  });
  const own = `tools["${slug}"]`;
  if (input.template?.kind === "municipality") {
    // The optimized gateway lists pages and exposes registry reads through call.
    for (const kind of ["address", "property"]) {
      const search = { kind, query: "tor" };
      const result = yield* call(own + ".properties.suggest", search);
      if (!result.ok || !isMunicipalSearch(result.value))
        return yield* Effect.fail("Municipal registry unavailable");
      const code = input.template.municipalityCode;
      if (!isMunicipalResult(result.value) || result.value.municipality !== code)
        return yield* Effect.fail("Municipality mismatch");
      const first = result.value.items[0];
      if (kind === "property" && first) {
        const parcel = yield* call(own + ".properties.resolve", { ...search, id: first.id });
        if (!parcel.ok || !isMunicipalResult(parcel.value) || parcel.value.municipality !== code)
          return yield* Effect.fail("Municipal property verification failed");
      }
    }
  }
  const projects = yield* call(own + ".cases.list");

  const identity = yield* call(own + ".files.identity");
  if (!identity.ok) return yield* Effect.fail("File identity unavailable");
  const { app, publicKey } = yield* decodeIdentity(identity.value);
  if (app !== input.app || !(yield* input.bindKey(publicKey)))
    return yield* Effect.fail("File identity mismatch");
  const link = yield* call(own + ".files.presign", {
    key: orgPrefix(input.orgId) + "files/plana-verification",
  });
  if (!link.ok) return yield* Effect.fail("File grant unavailable");
  if (!matchesReader(input.orgId, input.storage, link.value)) {
    return yield* Effect.fail("Unexpected file reader");
  }
  const objects = yield* call(own + ".files.list", { prefix: "plana-verification" });
  if (!projects.ok) return yield* Effect.fail("Case list unavailable");
  if (!objects.ok) return yield* Effect.fail("File list unavailable");
  yield* cases(projects.value).pipe(Effect.mapError(() => "Case list unavailable"));
  yield* files(objects.value).pipe(Effect.mapError(() => "File list unavailable"));
  for (const path of [
    'tools["property-base"].cases.list',
    'tools["municipality-base"].cases.list',
    "tools.executor.apps.install",
    "tools.executor.appManagement.create",
    "tools.executor.appManagement.copy",
  ]) {
    const result = yield* call(path);
    if (result.ok || result.error?.kind !== "UnknownTool") {
      return yield* Effect.fail("Unexpected scope");
    }
  }
}, Effect.scoped);

const oauthRequest = <T>(request: () => Promise<T>) =>
  Effect.tryPromise({ try: request, catch: () => "consent" as const });

const oauthServer = (origin: string) => ({
  issuer: origin + "/api/auth",
  registration_endpoint: origin + "/api/auth/oauth2/register",
  token_endpoint: origin + "/api/auth/oauth2/token",
  revocation_endpoint: origin + "/api/auth/oauth2/revoke",
});

// Registers a temporary public PKCE client for the exact locked MCP URL.
// The PKCE verifier stays inside the Cloudflare Workflow step state; only the
// authorize URL is surfaced for the maintainer's browser consent.
export const prepareConsent = Effect.fn("Provisioning.prepareConsent")(function* (
  config: ProvisioningConfig,
  input: {
    readonly stage: Stage;
    readonly orgId: string;
    readonly storage: Storage;
    readonly executor: Executor;
    readonly template: Template | null;
    readonly outcomeProfile: OutcomeProfile | null;
  },
) {
  yield* verifyAccess(config, input.storage).pipe(
    Effect.catchCause(() => Effect.fail("storage" as const)),
  );
  const copy = yield* reconcileExecutor(config, input);
  const origin = yield* validateNextOrigin(input.stage, config.nextOrigin).pipe(
    Effect.mapError(() => "connection" as const),
  );
  const resource = origin + "/mcp?connection=" + copy.connection;
  const server = oauthServer(origin);
  const options = { [OAuth.allowInsecureRequests]: origin.startsWith("http://127.0.0.1:") };
  const redirect = "http://127.0.0.1:49217/callback";
  const client = yield* oauthRequest(async () =>
    OAuth.processDynamicClientRegistrationResponse(
      await OAuth.dynamicClientRegistrationRequest(
        server,
        {
          client_name: "Plana company workspaces",
          redirect_uris: [redirect],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        options,
      ),
    ),
  );
  const state = OAuth.generateRandomState();
  const verifier = OAuth.generateRandomCodeVerifier();
  const query = new URLSearchParams({
    response_type: "code",
    redirect_uri: redirect,
    client_id: client.client_id,
    resource,
    scope: "mcp offline_access",
    state,
    code_challenge_method: "S256",
    code_challenge: yield* oauthRequest(() => OAuth.calculatePKCECodeChallenge(verifier)),
  });
  return yield* decodeChallenge({
    origin,
    resource,
    redirect,
    clientId: client.client_id,
    clientSecret: typeof client.client_secret === "string" ? client.client_secret : null,
    state,
    verifier,
    authorizeUrl: origin + "/api/auth/oauth2/authorize?" + query,
    slug: copy.slug,
  }).pipe(Effect.mapError(() => "consent" as const));
});

export const completeVerification = Effect.fn("Provisioning.completeVerification")(function* (
  input: VerificationInput,
  challenge: ConsentChallenge,
  callbackUrl: string,
) {
  const callback = URL.parse(callbackUrl.trim());
  if (!callback || callback.origin + callback.pathname !== challenge.redirect) {
    return yield* Effect.fail("consent" as const);
  }
  const server = oauthServer(challenge.origin);
  const client: OAuth.Client = {
    client_id: challenge.clientId,
    ...(challenge.clientSecret !== null ? { client_secret: challenge.clientSecret } : {}),
  };
  const auth =
    challenge.clientSecret !== null ? OAuth.ClientSecretPost(challenge.clientSecret) : OAuth.None();
  const options = {
    [OAuth.allowInsecureRequests]: challenge.origin.startsWith("http://127.0.0.1:"),
  };
  const params = { ...options, additionalParameters: { resource: challenge.resource } };
  const grant = yield* oauthRequest(async () =>
    OAuth.processAuthorizationCodeResponse(
      server,
      client,
      await OAuth.authorizationCodeGrantRequest(
        server,
        client,
        auth,
        OAuth.validateAuthResponse(server, client, callback, challenge.state),
        challenge.redirect,
        challenge.verifier,
        params,
      ),
    ),
  );
  const revoke = (token: string) =>
    oauthRequest(async () =>
      OAuth.processRevocationResponse(
        await OAuth.revocationRequest(server, client, auth, token, options),
      ),
    );
  const refresh = grant.refresh_token;
  if (!refresh) {
    yield* revoke(grant.access_token).pipe(Effect.ignore);
    return yield* Effect.fail("consent" as const);
  }
  const fresh = yield* oauthRequest(async () =>
    OAuth.processRefreshTokenResponse(
      server,
      client,
      await OAuth.refreshTokenGrantRequest(server, client, auth, refresh, params),
    ),
  ).pipe(
    Effect.onExit((exit) =>
      exit._tag === "Failure" ? revoke(refresh).pipe(Effect.ignore) : Effect.void,
    ),
  );
  const checked = yield* probe(challenge.resource, fresh.access_token, challenge.slug, input).pipe(
    Effect.exit,
  );
  if (checked._tag === "Failure" || fresh.access_token === grant.access_token) {
    yield* revoke(fresh.refresh_token ?? refresh).pipe(Effect.ignore);
    if (checked._tag === "Success") return yield* Effect.fail("Unchanged access grant" as const);
    const first = checked.cause.reasons[0];
    return yield* Effect.fail(
      first?._tag === "Fail" && isVerificationBlock(first.error)
        ? first.error
        : ("verification" as const),
    );
  }
  return {
    resource: challenge.resource,
    clientId: challenge.clientId,
    clientSecret: challenge.clientSecret,
    access: fresh.access_token,
    refresh: fresh.refresh_token ?? refresh,
    expiresAt: (yield* Clock.currentTimeMillis) + (fresh.expires_in ?? 60) * 1000,
  };
});
