import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { McpClient, McpProtocol } from "effect/ai";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as OAuth from "oauth4webapi";

import type { Task, Receipt } from "../../src/provisioning/model.ts";
import { assessmentTools, nextOrigin, reconcileExecutor } from "./executor.ts";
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

const appOnly = Schema.is(
  Schema.Struct({
    ui: Schema.Struct({
      resourceUri: Schema.NonEmptyString,
      visibility: Schema.Tuple([Schema.Literal("app")]),
    }),
  }),
);
const probe = Effect.fn("Provisioning.probe")(function* (
  url: string,
  access: string,
  slug: string,
  reporting: boolean,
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
  if (reporting) {
    for (const name of assessmentTools) {
      const scoped = tools.find((t) => t.name === slug + "." + name);
      if (!scoped || !appOnly(scoped._meta))
        return yield* Effect.fail("Missing app-only assessment tool");
    }
  }
  const tool = tools.find((t) => t.name === "call");
  if (!tool) return yield* Effect.fail("Missing call tool");
  const call = Effect.fn("Provisioning.probeTool")(function* (path: string) {
    const out = yield* client.callTool(
      { tool, arguments: { calls: { path, input: {} } } },
      { timeout: "20 seconds" },
    );
    const result = yield* response(out.structuredContent);
    return result.execution.value;
  });
  const own = `tools["${slug}"]`;
  const projects = yield* call(own + ".cases.list");
  const objects = yield* call(own + ".files.list");
  if (!projects.ok || !objects.ok) return yield* Effect.fail("Business read denied");
  yield* cases(projects.value);
  yield* files(objects.value);
  for (const path of [
    'tools["property-base"].cases.list',
    "tools.executor.apps.install",
    "tools.executor.appManagement.create",
    "tools.executor.appManagement.copy",
  ]) {
    const result = yield* call(path);
    if (result.ok || result.error?.kind !== "UnknownTool")
      return yield* Effect.fail("Unexpected scope");
  }
}, Effect.scoped);

const oauthRequest = <T>(request: () => Promise<T>) =>
  Effect.tryPromise({ try: request, catch: () => "consent" as const });
export type Consent = (
  url: string,
  connection: string,
) => Effect.Effect<Redacted.Redacted<string>, "consent">;

// A temporary public client proves exactly the URL that Policy will lock.
// Each sandbox subsequently gets its own grant through T3's OAuth flow.
export const verify = Effect.fn("Provisioning.verify")(function* (task: Task, consent: Consent) {
  if (!task.storage || !task.executor) return yield* Effect.fail("verification" as const);
  yield* verifyAccess(task.storage).pipe(Effect.catchCause(() => Effect.fail("storage" as const)));
  const copy = yield* reconcileExecutor(task);
  const origin = yield* nextOrigin(task.stage).pipe(Effect.mapError(() => "connection" as const));
  const resource = origin + "/mcp?connection=" + copy.connection;
  const server = {
    issuer: origin + "/api/auth",
    registration_endpoint: origin + "/api/auth/oauth2/register",
    token_endpoint: origin + "/api/auth/oauth2/token",
    revocation_endpoint: origin + "/api/auth/oauth2/revoke",
  };
  const options = { [OAuth.allowInsecureRequests]: origin.startsWith("http://127.0.0.1:") };
  const redirect = "http://127.0.0.1:49217/callback";
  const client = yield* oauthRequest(async () =>
    OAuth.processDynamicClientRegistrationResponse(
      await OAuth.dynamicClientRegistrationRequest(
        server,
        {
          client_name: "Plana verification",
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
  const target = yield* consent(origin + "/api/auth/oauth2/authorize?" + query, copy.connection);
  const callback = URL.parse(Redacted.value(target));
  if (!callback || callback.origin + callback.pathname !== redirect)
    return yield* Effect.fail("consent" as const);
  const auth =
    typeof client.client_secret === "string"
      ? OAuth.ClientSecretPost(client.client_secret)
      : OAuth.None();
  const params = { ...options, additionalParameters: { resource } };
  const grant = yield* oauthRequest(async () =>
    OAuth.processAuthorizationCodeResponse(
      server,
      client,
      await OAuth.authorizationCodeGrantRequest(
        server,
        client,
        auth,
        OAuth.validateAuthResponse(server, client, callback, state),
        redirect,
        verifier,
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
    yield* revoke(grant.access_token);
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
  const checked = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const result = yield* restore(
        probe(resource, fresh.access_token, copy.slug, task.reportingId !== null),
      ).pipe(Effect.exit);
      yield* revoke(fresh.refresh_token ?? refresh);
      return result;
    }),
  );
  if (checked._tag === "Failure" || fresh.access_token === grant.access_token)
    return yield* Effect.fail("verification" as const);
  const after = yield* HttpClientRequest.post(resource).pipe(
    HttpClientRequest.bearerToken(fresh.access_token),
    HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
    HttpClientRequest.bodyJsonUnsafe({
      jsonrpc: "2.0",
      method: "initialize",
      id: 1,
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "plana-verification", version: "1" },
      },
    }),
    HttpClient.execute,
    Effect.mapError(() => "verification" as const),
  );
  if (after.status !== 401) return yield* Effect.fail("verification" as const);
  return {
    kind: "verify",
    checks: {
      reader: true,
      parent: true,
      audience: true,
      scopedRead: true,
      managementDenied: true,
    },
  } satisfies Receipt;
});
