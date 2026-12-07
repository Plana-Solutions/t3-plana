import { it, assert } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { makeClerkTokenVerifier } from "./clerkAuth.ts";
import { makePolicyHttpHandler } from "./http.ts";
import { PolicyKek, layerMemory } from "./service.ts";

const AUDIENCE = "t3-code-relay";

const base64Url = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url");

/** A throwaway signing key standing in for a Clerk instance, so `verifyToken` runs for real. */
const makeClerkInstance = Effect.promise(async () => {
  const keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey));
  const jwtKey = `-----BEGIN PUBLIC KEY-----\n${spki.toString("base64")}\n-----END PUBLIC KEY-----`;
  const sign = async (now: number, claims: Record<string, unknown>): Promise<string> => {
    // `cat` is the category Clerk stamps on JWT-template tokens; `verifyToken` checks it.
    const header = base64Url(
      JSON.stringify({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: "cl_B7d4PD222AAA" }),
    );
    const payload = base64Url(
      JSON.stringify({
        iss: "https://clerk.plana.test",
        iat: now,
        nbf: now - 5,
        exp: now + 60,
        ...claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keys.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
  };
  return {
    jwtKey: Redacted.make(jwtKey),
    // `verifyToken` checks expiry against the wall clock, so these tests run on the live clock.
    sign: (claims: Record<string, unknown>) =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        return yield* Effect.promise(() => sign(now, claims));
      }),
  };
});

it.live("reads the organization and role from a token the Clerk instance signed", () =>
  Effect.gen(function* () {
    const clerk = yield* makeClerkInstance;
    const verify = makeClerkTokenVerifier({ jwtKey: clerk.jwtKey, audience: AUDIENCE });

    const token = yield* clerk.sign({
      sub: "user_anna",
      aud: AUDIENCE,
      org_id: "org_genova",
      org_role: "org:admin",
    });
    assert.deepEqual(yield* verify(token), {
      userId: "user_anna",
      orgId: "org_genova",
      orgRole: "org:admin",
    });

    const noActiveOrg = yield* clerk.sign({
      sub: "user_anna",
      aud: AUDIENCE,
      org_id: null,
      org_role: null,
    });
    assert.deepEqual(yield* verify(noActiveOrg), {
      userId: "user_anna",
      orgId: null,
      orgRole: null,
    });
  }),
);

it.live("rejects tokens that are forged, expired, or minted for another audience", () =>
  Effect.gen(function* () {
    const clerk = yield* makeClerkInstance;
    const otherInstance = yield* makeClerkInstance;
    const verify = makeClerkTokenVerifier({ jwtKey: clerk.jwtKey, audience: AUDIENCE });
    const admin = { sub: "user_anna", org_id: "org_genova", org_role: "org:admin" };
    const past = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 3600;

    const rejected = yield* Effect.all([
      otherInstance.sign({ ...admin, aud: AUDIENCE }),
      clerk.sign({ ...admin, aud: AUDIENCE, iat: past, nbf: past, exp: past + 60 }),
      clerk.sign({ ...admin, aud: "another-service" }),
      // A plain Clerk session token has no `aud`; only the JWT template adds it.
      clerk.sign(admin),
    ]);
    for (const token of rejected) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(verify(token))));
    }
  }),
);

it.live("lets a Clerk organization admin manage only their own organization", () =>
  Effect.gen(function* () {
    const clerk = yield* makeClerkInstance;
    const handler = makePolicyHttpHandler({
      readToken: Redacted.make("read-secret"),
      verifyClerkToken: makeClerkTokenVerifier({ jwtKey: clerk.jwtKey, audience: AUDIENCE }),
    });
    const layer = layerMemory.pipe(
      Layer.provide(
        Layer.succeed(PolicyKek, {
          kek: Redacted.make("test-master-kek-32-bytes-minimum-entropy"),
          keyVersion: 1,
        }),
      ),
    );
    const tokenFor = (claims: Record<string, unknown>) => clerk.sign({ aud: AUDIENCE, ...claims });
    const putPolicy = (orgId: string, token: string) =>
      handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`https://policy.plana.local/v1/orgs/${orgId}/policy`, {
              method: "PUT",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify({ schemaVersion: 1, organization: "Genova" }),
            }),
          ),
        ),
      );
    const get = (path: string, token: string) =>
      handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`https://policy.plana.local${path}`, {
              headers: { authorization: `Bearer ${token}` },
            }),
          ),
        ),
      );

    yield* Effect.gen(function* () {
      const admin = yield* tokenFor({
        sub: "user_anna",
        org_id: "org_genova",
        org_role: "org:admin",
      });
      const member = yield* tokenFor({
        sub: "user_bo",
        org_id: "org_genova",
        org_role: "org:member",
      });
      const noActiveOrg = yield* tokenFor({ sub: "user_cy", org_id: null, org_role: null });

      assert.equal((yield* putPolicy("org_genova", admin)).status, 200);
      assert.equal((yield* get("/v1/orgs/org_genova/secrets", admin)).status, 200);

      const audit = yield* get("/v1/orgs/org_genova/audit", admin);
      const auditBody = yield* Effect.promise(() => HttpServerResponse.toWeb(audit).text());
      assert.include(auditBody, "clerk:user_anna");

      assert.equal((yield* putPolicy("org_other", admin)).status, 403);
      assert.equal((yield* get("/v1/orgs/org_other/policy", admin)).status, 403);

      assert.equal((yield* putPolicy("org_genova", member)).status, 403);
      assert.equal((yield* get("/v1/orgs/org_genova/policy", member)).status, 403);
      assert.equal((yield* get("/v1/orgs/org_genova/secrets", member)).status, 403);

      assert.equal((yield* putPolicy("org_genova", noActiveOrg)).status, 403);

      assert.equal((yield* putPolicy("org_genova", "not-a-token")).status, 401);
      assert.equal((yield* putPolicy("org_genova", "read-secret")).status, 403);
      assert.equal((yield* get("/v1/orgs/org_genova/policy", "read-secret")).status, 200);
    }).pipe(Effect.provide(layer));
  }),
);
