import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ClerkLogin from "./ClerkLogin.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const FRONTEND_API = "example-app.clerk.accounts.dev";
const ISSUER = `https://${FRONTEND_API}`;
const PUBLISHABLE_KEY = `pk_test_${btoa(`${FRONTEND_API}$`)}`;
const ORIGIN = "https://genova.example.com";
const NOW_SECONDS = 1_800_000_000;
const KID = "ins_test_key";
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const generateKeys = () =>
  crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );

const clerkKeys = await generateKeys();
const otherKeys = await generateKeys();
const publicJwk = await crypto.subtle.exportKey("jwk", clerkKeys.publicKey);

const mintToken = (
  claims: Record<string, unknown>,
  signingKey: typeof clerkKeys.privateKey = clerkKeys.privateKey,
) =>
  Effect.promise(async () => {
    const header = Base64Url.encode(JSON.stringify({ alg: "RS256", kid: KID, typ: "JWT" }));
    const payload = Base64Url.encode(
      JSON.stringify({
        iss: ISSUER,
        sub: "user_genova",
        azp: ORIGIN,
        iat: NOW_SECONDS,
        nbf: NOW_SECONDS - 10,
        exp: NOW_SECONDS + 60,
        ...claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      RSA,
      signingKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${Base64Url.encode(new Uint8Array(signature))}`;
  });

const layerJwksServer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        request.url === `${ISSUER}/.well-known/jwks.json`
          ? Response.json({ keys: [{ ...publicJwk, kid: KID }] })
          : new Response(null, { status: 404 }),
      ),
    ),
  ),
);

const layerServerConfig = (clerkLoginPublishableKey: string | undefined) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return { ...config, clerkLoginPublishableKey } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-clerk-login-test-" })));

const layerClerkLogin = (clerkLoginPublishableKey: string | undefined) =>
  ClerkLogin.layer.pipe(
    Layer.provideMerge(EnvironmentAuth.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(layerServerConfig(clerkLoginPublishableKey)),
    Layer.provide(layerJwksServer),
  );

const client = { deviceType: "desktop" as const, browser: "Chrome" };

const signIn = (
  token: string,
  origin: string | undefined = ORIGIN,
  previousSessionToken?: string,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_SECONDS * 1000);
    const clerkLogin = yield* ClerkLogin.ClerkLogin;
    return yield* clerkLogin.signIn({ token, origin, client, previousSessionToken });
  });

const rejectionReason = (token: string, origin?: string) =>
  signIn(token, origin).pipe(
    Effect.flip,
    Effect.map((error) =>
      error._tag === "ClerkLoginRejectedError" ? (error.detail ?? error.reason) : error._tag,
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))("ClerkLogin", (it) => {
  it.effect(
    "admits a Clerk app session directly as a browser session without minting pairing links",
    () =>
      Effect.gen(function* () {
        const result = yield* signIn(yield* mintToken({}));
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* auth.authenticateHttpRequest({
          cookies: { [(yield* auth.getDescriptor()).sessionCookieName]: result.sessionToken },
          headers: {},
        } as unknown as Parameters<typeof auth.authenticateHttpRequest>[0]);

        expect(result.response.sessionMethod).toBe("browser-session-cookie");
        expect(session.subject).toBe("clerk:user_genova");
        expect(yield* auth.listPairingLinks()).toEqual([]);
        expect((yield* auth.listSessions()).map((entry) => entry.subject)).toEqual([
          "clerk:user_genova",
        ]);

        const replacement = yield* signIn(
          yield* mintToken({ sub: "user_next" }),
          ORIGIN,
          result.sessionToken,
        );
        expect((yield* auth.listSessions()).map((entry) => entry.subject)).toEqual([
          "clerk:user_next",
        ]);
        expect(replacement.sessionToken).not.toBe(result.sessionToken);
      }).pipe(Effect.provide(layerClerkLogin(PUBLISHABLE_KEY))),
  );

  it.effect("rejects tokens from another app, another page, or past their expiry", () =>
    Effect.gen(function* () {
      expect(yield* rejectionReason(yield* mintToken({}, otherKeys.privateKey))).toBe(
        "SignatureVerificationFailed",
      );
      expect(yield* rejectionReason(yield* mintToken({ iss: "https://other.clerk.dev" }))).toBe(
        "ClaimValidationFailed.iss.mismatch",
      );
      expect(yield* rejectionReason(yield* mintToken({ azp: "https://evil.example" }))).toBe(
        "wrong_origin",
      );
      expect(yield* rejectionReason(yield* mintToken({}), "https://evil.example")).toBe(
        "wrong_origin",
      );
      expect(yield* rejectionReason(yield* mintToken({ exp: NOW_SECONDS - 60 }))).toBe(
        "ClaimValidationFailed.exp.expired",
      );
      expect(yield* rejectionReason(yield* mintToken({ sts: "pending" }))).toBe("pending_session");
      expect(yield* rejectionReason("not-a-jwt")).toBe("InvalidToken");
    }).pipe(Effect.provide(layerClerkLogin(PUBLISHABLE_KEY))),
  );

  it.effect("admits nobody when the server has no Clerk app configured", () =>
    Effect.gen(function* () {
      expect(yield* rejectionReason(yield* mintToken({}))).toBe("disabled");
    }).pipe(Effect.provide(layerClerkLogin(undefined))),
  );
});
