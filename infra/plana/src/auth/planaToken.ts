import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { RuntimeContext } from "alchemy";

import { PlanaAuth } from "./planaAuth.ts";
import { primaryRole, type OrgRole } from "./roles.ts";

/** What the policy gate reads from a verified Plana token. */
export interface PlanaOrgClaims {
  readonly userId: string;
  /** Null when the person has no organization. */
  readonly orgId: string | null;
  readonly orgRole: OrgRole | null;
}

export class PlanaTokenRejected extends Schema.TaggedError<PlanaTokenRejected>()(
  "PlanaTokenRejected",
  { cause: Schema.Defect() },
) {}

export type PlanaTokenVerifier = (
  token: string,
) => Effect.Effect<PlanaOrgClaims, PlanaTokenRejected>;

const Claims = Schema.Struct({
  sub: Schema.String,
  org_id: Schema.optional(Schema.NullOr(Schema.String)),
  org_role: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeKeySet = Schema.decodeUnknownEffect(Jwks.KeySet);
const cryptoLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

/**
 * Verifies a token issued by this auth instance against the instance's own key set, so the Worker
 * never fetches its own `/api/plana-auth/jwks` over the network. Relay and other services verify the
 * same token from the published JWKS.
 */
export const makePlanaTokenVerifier = Effect.fn("PlanaToken.makeVerifier")(function* (config: {
  readonly issuer: string;
  readonly audience: string;
}): Effect.fn.Return<PlanaTokenVerifier, never, PlanaAuth | RuntimeContext> {
  const auth = yield* PlanaAuth;
  const runtime = yield* RuntimeContext;
  return Effect.fn("PolicyHttp.verifyPlanaToken")(
    function* (token: string) {
      const keySet = yield* auth.api.getJwks().pipe(Effect.flatMap(decodeKeySet));
      const { claims } = yield* Jwt.verifyWithKeySet(Claims, token, {
        issuer: config.issuer.replace(/\/+$/, ""),
        audience: config.audience,
        algorithms: ["EdDSA"],
      }).pipe(Effect.provideServiceEffect(Jwks.Jwks, Jwks.makeLocal(keySet)));
      return {
        userId: claims.sub,
        orgId: claims.org_id ?? null,
        orgRole: primaryRole(claims.org_role),
      };
    },
    (effect) =>
      effect.pipe(
        Effect.provide(cryptoLayer),
        Effect.provideService(RuntimeContext, runtime),
        Effect.mapError((cause) => new PlanaTokenRejected({ cause })),
      ),
  );
});
