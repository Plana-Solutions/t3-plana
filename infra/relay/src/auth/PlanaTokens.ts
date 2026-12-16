import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Signature from "effect/crypto/Signature";
import { Jwks } from "effect/jose";
import { verifyPlanaJwt } from "@t3tools/shared/planaJwt";

import * as RelayConfiguration from "../Config.ts";

export class PlanaTokenRejected extends Schema.TaggedError<PlanaTokenRejected>()(
  "PlanaTokenRejected",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Plana token verification failed";
  }
}

export interface PlanaPrincipal {
  readonly userId: string;
  readonly orgId: string | null;
  readonly orgRole: string | null;
  readonly email: string | null;
}

export const jwksUrl = (issuer: string) => `${issuer.replace(/\/+$/, "")}/api/plana-auth/jwks`;

export class PlanaTokens extends Context.Service<
  PlanaTokens,
  { readonly verify: (token: string) => Effect.Effect<PlanaPrincipal, PlanaTokenRejected> }
>()("t3code-relay/auth/PlanaTokens") {}

export const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const jwks = yield* Jwks.Jwks;
  const signature = yield* Signature.Signature;
  return PlanaTokens.of({
    verify: Effect.fn("relay.auth.plana.verify")(function* (token) {
      const { claims } = yield* verifyPlanaJwt(token, {
        issuer: config.planaAuthIssuer,
        audience: config.planaAuthAudience,
      }).pipe(
        Effect.provideService(Jwks.Jwks, jwks),
        Effect.provideService(Signature.Signature, signature),
        Effect.mapError((cause) => new PlanaTokenRejected({ cause })),
      );
      return {
        userId: claims.sub,
        orgId: claims.org_id || null,
        orgRole: claims.org_role || null,
        email: claims.email || null,
      };
    }),
  });
});

export const layer = Layer.effect(PlanaTokens, make);
