import * as Schema from "effect/Schema";
import * as Jwt from "effect/jose/Jwt";

const Claims = Schema.Struct({
  sub: Schema.NonEmptyString,
  email: Schema.optional(Schema.NullOr(Schema.String)),
  org_id: Schema.optional(Schema.NullOr(Schema.String)),
  org_role: Schema.optional(Schema.NullOr(Schema.String)),
});

export const verifyPlanaJwt = (token: string, config: { issuer: string; audience: string }) =>
  Jwt.verifyWithKeySet(Claims, token, {
    issuer: config.issuer.replace(/\/+$/, ""),
    audience: config.audience,
    algorithms: ["EdDSA"],
    requiredClaims: ["sub", "exp"],
  });
