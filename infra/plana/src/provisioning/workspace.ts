import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  signPolicyReadToken,
  verifyPolicyReadToken,
  type PolicyReadTokenClaims,
} from "@t3tools/shared/planaPolicyToken";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as OAuth from "oauth4webapi";

import { executorNextOrigin } from "./model.ts";

export const WorkspaceGrant = Schema.Struct({
  resource: Schema.NonEmptyString,
  clientId: Schema.NonEmptyString,
  clientSecret: Schema.NullOr(Schema.String),
  refresh: Schema.NonEmptyString,
  access: Schema.NonEmptyString,
  expiresAt: Schema.Number,
});
export type WorkspaceGrant = typeof WorkspaceGrant.Type;

export const renewGrant = Effect.fn("Workspace.renew")(function* (
  grant: WorkspaceGrant,
  now: number,
  origin: string = executorNextOrigin,
) {
  const server = {
    issuer: origin + "/api/auth",
    token_endpoint: origin + "/api/auth/oauth2/token",
  };
  const client = { client_id: grant.clientId };
  const auth =
    grant.clientSecret === null ? OAuth.None() : OAuth.ClientSecretPost(grant.clientSecret);
  const options = {
    [OAuth.allowInsecureRequests]: /^http:\/\/127\.0\.0\.1:\d+$/.test(origin),
  };
  const fresh = yield* Effect.tryPromise({
    try: async () =>
      OAuth.processRefreshTokenResponse(
        server,
        client,
        await OAuth.refreshTokenGrantRequest(server, client, auth, grant.refresh, {
          ...options,
          additionalParameters: { resource: grant.resource },
        }),
      ),
    catch: () => "refresh" as const,
  });
  return {
    ...grant,
    access: fresh.access_token,
    refresh: fresh.refresh_token ?? grant.refresh,
    expiresAt: now + (fresh.expires_in ?? 60) * 1000,
  };
});

const epoch = (now: number) => Math.floor(now / 900_000);
const workspaceKey = (key: Redacted.Redacted<string>, slot: number) =>
  Redacted.make("plana-workspace-mcp-v1:" + slot + ":" + Redacted.value(key));

export const workspaceToken = (
  key: Redacted.Redacted<string>,
  claims: PolicyReadTokenClaims,
  now: number,
) => signPolicyReadToken(workspaceKey(key, epoch(now)), claims);

export const workspaceMcp = Effect.fn("Workspace.mcp")(
  function* (
    key: Redacted.Redacted<string>,
    member: (identity: PolicyReadTokenClaims) => Effect.Effect<string | null>,
    resolve: (orgId: string) => Effect.Effect<{ resource: string; access: string } | null>,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const denied = HttpServerResponse.empty({ status: 403 });
    if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE")
      return denied;
    const bearer = request.headers.authorization;
    if (!bearer?.startsWith("Bearer ") || bearer.length > 1024) return denied;
    const slot = epoch(yield* Clock.currentTimeMillis);
    const token = bearer.slice(7);
    const identity =
      (yield* verifyPolicyReadToken(workspaceKey(key, slot), token)) ??
      (yield* verifyPolicyReadToken(workspaceKey(key, slot - 1), token));
    if (!identity || !(yield* member(identity))) return denied;
    const grant = yield* resolve(identity.orgId);
    if (!grant) return denied;

    const headers = new Headers({ authorization: "Bearer " + grant.access });
    for (const name of [
      "accept",
      "content-type",
      "mcp-session-id",
      "mcp-protocol-version",
      "last-event-id",
      "mcp-method",
      "mcp-name",
      "traceparent",
    ]) {
      const value = request.headers[name];
      if (value) headers.set(name, value);
    }
    const upstream = HttpClientRequest.make(request.method)(grant.resource, { headers });
    const response = yield* HttpClient.execute(
      request.method === "POST"
        ? HttpClientRequest.bodyStream(upstream, request.stream, {
            contentType: request.headers["content-type"],
          })
        : upstream,
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    );
    if (response.status >= 300 && response.status < 400) return denied;
    const out = new Headers({ "cache-control": "no-store" });
    for (const name of ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"]) {
      const value = response.headers[name];
      if (value) out.set(name, value);
    }
    const options = { status: response.status, headers: out };
    return response.status === 204 || response.status === 205
      ? HttpServerResponse.empty(options)
      : HttpServerResponse.stream(response.stream, options);
  },
  Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 502 }))),
);
