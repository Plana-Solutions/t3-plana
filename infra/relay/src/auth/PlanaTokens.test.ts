import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import { Jwk, Jwks, Jwt } from "effect/jose";

import * as RelayConfiguration from "../Config.ts";
import * as PlanaTokens from "./PlanaTokens.ts";

const ISSUER = "https://dashboard.plana.test";
const AUDIENCE = "t3-code-relay";

const config = {
  planaAuthIssuer: ISSUER,
  planaAuthAudience: AUDIENCE,
} as unknown as RelayConfiguration.RelayConfiguration["Service"];

const TokenClaims = Schema.Struct({
  ...Jwt.RegisteredClaims.fields,
  email: Schema.String,
  org_id: Schema.NullOr(Schema.String),
  org_role: Schema.NullOr(Schema.String),
});

const NOW_SECONDS = 1_800_000_000;
const nowSeconds = () => NOW_SECONDS;

const makeKeys = Effect.gen(function* () {
  const trusted = yield* Jwk.generateKeyPair({ algorithm: "EdDSA", kid: "trusted" });
  const rogue = yield* Jwk.generateKeyPair({ algorithm: "EdDSA", kid: "trusted" });
  return { trusted, rogue };
});

const mint = Effect.fnUntraced(function* (
  key: Jwk.KeyPair,
  overrides: Partial<typeof TokenClaims.Type> = {},
  includeExpiry = true,
) {
  const privateKey = yield* Jwk.importPrivate(key.privateKey, "EdDSA");
  return yield* Jwt.sign(
    TokenClaims,
    {
      iss: ISSUER,
      aud: AUDIENCE,
      sub: "user_ba_1",
      email: "a@example.com",
      org_id: "org_1",
      org_role: "admin",
      iat: nowSeconds(),
      ...(includeExpiry ? { exp: nowSeconds() + 900 } : {}),
      ...overrides,
    },
    privateKey,
  ).pipe(Effect.map(Redacted.value));
});

const layerCrypto = Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const verify = (publicKey: Jwk.KeyPair["publicKey"], token: string) =>
  Effect.gen(function* () {
    const tokens = yield* PlanaTokens.make;
    return yield* tokens.verify(token);
  }).pipe(
    Effect.provide(Jwks.layerLocal({ keys: [publicKey] })),
    Effect.provideService(RelayConfiguration.RelayConfiguration, config),
    Effect.provide(layerCrypto),
  );

const rejected = (label: string, publicKey: Jwk.KeyPair["publicKey"], token: string) =>
  verify(publicKey, token).pipe(
    Effect.flip,
    Effect.map((error) => `${label}:${error._tag}`),
    Effect.orElseSucceed(() => `${label}:ACCEPTED`),
  );

describe("PlanaTokens", () => {
  it.effect("accepts a valid EdDSA token and returns the org claims", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1_000);
      const { trusted } = yield* makeKeys;
      expect(yield* verify(trusted.publicKey, yield* mint(trusted))).toEqual({
        userId: "user_ba_1",
        orgId: "org_1",
        orgRole: "admin",
        email: "a@example.com",
      });
      expect(
        yield* verify(trusted.publicKey, yield* mint(trusted, { org_id: null, org_role: null })),
      ).toEqual({ userId: "user_ba_1", orgId: null, orgRole: null, email: "a@example.com" });
    }).pipe(Effect.provide(layerCrypto)),
  );

  it.effect("rejects a wrong issuer, wrong audience, expired token and bad signature", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1_000);
      const { trusted, rogue } = yield* makeKeys;
      const outcomes = [
        yield* rejected(
          "issuer",
          trusted.publicKey,
          yield* mint(trusted, { iss: "https://evil.test" }),
        ),
        yield* rejected(
          "audience",
          trusted.publicKey,
          yield* mint(trusted, { aud: "someone-else" }),
        ),
        yield* rejected(
          "expired",
          trusted.publicKey,
          yield* mint(trusted, { iat: nowSeconds() - 2_000, exp: nowSeconds() - 1_000 }),
        ),
        yield* rejected("missing expiry", trusted.publicKey, yield* mint(trusted, {}, false)),
        yield* rejected("empty subject", trusted.publicKey, yield* mint(trusted, { sub: "" })),
        yield* rejected("signature", trusted.publicKey, yield* mint(rogue)),
        yield* rejected("garbage", trusted.publicKey, "not-a-jwt"),
      ];
      expect(outcomes).toEqual([
        "issuer:PlanaTokenRejected",
        "audience:PlanaTokenRejected",
        "expired:PlanaTokenRejected",
        "missing expiry:PlanaTokenRejected",
        "empty subject:PlanaTokenRejected",
        "signature:PlanaTokenRejected",
        "garbage:PlanaTokenRejected",
      ]);
    }).pipe(Effect.provide(layerCrypto)),
  );
});
