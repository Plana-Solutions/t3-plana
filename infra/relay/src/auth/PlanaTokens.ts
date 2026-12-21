import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Signature from "effect/crypto/Signature";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { Jwks, Jwt } from "effect/jose";

import { PLANA_AUTH_BASE_PATH } from "@t3tools/contracts";
import { optionalNonEmptyString } from "@t3tools/shared/planaOptionalConfig";

import { policyOrigin, relayAudience } from "../../../plana/src/policyOrigin.ts";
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
  readonly impersonationExpiresAt?: number;
  readonly userId: string;
  readonly orgId: string | null;
  readonly orgRole: string | null;
  readonly email: string | null;
}

const Claims = Schema.Struct({
  act: Schema.optionalKey(Schema.Struct({ sub: Schema.String })),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  org_id: Schema.optional(Schema.NullOr(Schema.String)),
  org_role: Schema.optional(Schema.NullOr(Schema.String)),
});

export const jwksUrl = (issuer: string) =>
  `${issuer.replace(/\/+$/, "")}${PLANA_AUTH_BASE_PATH}/jwks`;

export class PlanaTokens extends Context.Service<
  PlanaTokens,
  { readonly verify: (token: string) => Effect.Effect<PlanaPrincipal, PlanaTokenRejected> }
>()("t3code-relay/auth/PlanaTokens") {}

export const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const jwks = yield* Jwks.Jwks;
  const signature = yield* Signature.Signature;
  const issuer = config.planaAuthIssuer.replace(/\/+$/, "");

  return PlanaTokens.of({
    verify: Effect.fn("relay.auth.plana.verify")(function* (token) {
      const verified = yield* Jwt.verifyWithKeySet(Claims, token, {
        issuer,
        audience: config.planaAuthAudience,
        algorithms: ["EdDSA"],
        requiredClaims: ["sub", "exp"],
      }).pipe(
        Effect.provideService(Jwks.Jwks, jwks),
        Effect.provideService(Signature.Signature, signature),
        Effect.mapError((cause) => new PlanaTokenRejected({ cause })),
      );
      const userId = verified.registeredClaims.sub;
      if (!userId) return yield* new PlanaTokenRejected({ cause: "missing_subject" });
      return {
        ...(verified.claims.act ? { impersonationExpiresAt: verified.registeredClaims.exp! } : {}),
        userId,
        orgId: verified.claims.org_id || null,
        orgRole: verified.claims.org_role || null,
        email: verified.claims.email || null,
      };
    }),
  });
});

export const layer = Layer.effect(PlanaTokens, make);

export const fromConfig = Effect.fn("relay.auth.plana.fromConfig")(function* (
  stage: string,
  policyClient: Option.Option<HttpClient.HttpClient>,
) {
  const isProd = stage === "prod";
  const configuredIssuer = yield* optionalNonEmptyString("PLANA_AUTH_ISSUER");
  const configuredAudience = yield* optionalNonEmptyString("PLANA_AUTH_AUDIENCE");
  if (isProd && Option.isNone(configuredIssuer)) {
    return yield* Effect.die("PLANA_AUTH_ISSUER is required and must be non-empty in prod");
  }
  if (isProd && Option.isNone(configuredAudience)) {
    return yield* Effect.die("PLANA_AUTH_AUDIENCE is required and must be non-empty in prod");
  }
  if (isProd && Option.isNone(policyClient)) {
    return yield* Effect.die(
      "RELAY_POLICY_STACK is required in prod to avoid Cloudflare same-zone JWKS routing bypass",
    );
  }
  const pairedStage = stage === "staging" ? "staging" : "dev";
  const issuer = Option.getOrElse(configuredIssuer, () => policyOrigin(pairedStage));
  const audience = Option.getOrElse(configuredAudience, () => relayAudience(pairedStage));
  const jwks = yield* Jwks.makeRemote({ url: jwksUrl(issuer) }).pipe(
    Effect.provide(
      Option.match(policyClient, {
        onSome: (client) => Layer.succeed(HttpClient.HttpClient, client),
        onNone: () =>
          FetchHttpClient.layer.pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
          ),
      }),
    ),
    Effect.orDie,
  );
  return { issuer, audience, layer: layer.pipe(Layer.provide(Layer.succeed(Jwks.Jwks, jwks))) };
});
