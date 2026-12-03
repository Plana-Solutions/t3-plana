import { clerkFrontendApiUrlFromPublishableKey } from "@t3tools/shared/relayAuth";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Signature from "effect/crypto/Signature";
import * as JoseError from "effect/jose/JoseError";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { AuthClientMetadata } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";

export class ClerkLoginRejectedError extends Schema.TaggedError<ClerkLoginRejectedError>()(
  "ClerkLoginRejectedError",
  {
    reason: Schema.Literals(["disabled", "invalid_token", "wrong_origin", "pending_session"]),
    /** Why `effect/jose` refused an `invalid_token`, for logs. */
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `The Clerk sign-in was rejected (${this.reason}).`;
  }
}

export class ClerkLoginKeysUnavailableError extends Schema.TaggedError<ClerkLoginKeysUnavailableError>()(
  "ClerkLoginKeysUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not load the Clerk app's signing keys.";
  }
}

type BrowserSession = Effect.Success<
  ReturnType<EnvironmentAuth.EnvironmentAuth["Service"]["createBrowserSession"]>
>;

export class ClerkLogin extends Context.Service<
  ClerkLogin,
  {
    /**
     * Trades a Clerk session token, minted for a page on `origin`, for a browser session here.
     * The session is issued through a one-minute pairing link so it lists and revokes like any
     * paired browser.
     */
    readonly signIn: (input: {
      readonly token: string;
      readonly origin: string | undefined;
      readonly client: AuthClientMetadata;
      readonly previousSessionToken: string | undefined;
    }) => Effect.Effect<
      BrowserSession,
      | ClerkLoginRejectedError
      | ClerkLoginKeysUnavailableError
      | ManagedLimits.ManagedPolicyRefusedError
      | EnvironmentAuth.ServerAuthInvalidCredentialError
      | EnvironmentAuth.ServerAuthInternalError
    >;
  }
>()("t3/auth/ClerkLogin") {}

const ClerkSessionClaims = Schema.Struct({
  sub: Schema.NonEmptyString,
  azp: Schema.optionalKey(Schema.String),
  sts: Schema.optionalKey(Schema.String),
});

const joseDetail = (error: JoseError.JoseError) =>
  error.reason._tag === "ClaimValidationFailed"
    ? `${error.reason._tag}.${error.reason.claim}.${error.reason.reason}`
    : error.reason._tag;

const disabled = ClerkLogin.of({
  signIn: Effect.fn("ClerkLogin.signIn")(function* () {
    return yield* new ClerkLoginRejectedError({ reason: "disabled" });
  }),
});

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  if (config.clerkLoginPublishableKey === undefined) return disabled;
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const signature = yield* Signature.Signature;

  const issuer = clerkFrontendApiUrlFromPublishableKey(config.clerkLoginPublishableKey);
  const jwks = yield* Jwks.makeRemote({ url: `${issuer}/.well-known/jwks.json` }).pipe(
    Effect.orDie,
  );

  const verify = Effect.fn("ClerkLogin.verify")(
    function* (token: string, origin: string | undefined) {
      const { claims } = yield* Jwt.verifyWithKeySet(ClerkSessionClaims, token, {
        issuer,
        algorithms: ["RS256"],
        clockTolerance: "5 seconds",
        requiredClaims: ["exp"],
      }).pipe(
        Effect.mapError((error) =>
          !JoseError.isJoseError(error)
            ? new ClerkLoginRejectedError({ reason: "invalid_token", detail: "SchemaError" })
            : error.reason._tag === "KeySetUnavailable"
              ? new ClerkLoginKeysUnavailableError({ cause: error })
              : new ClerkLoginRejectedError({ reason: "invalid_token", detail: joseDetail(error) }),
        ),
      );
      // A token is only good on the page Clerk minted it for, so another site cannot replay one.
      if (origin === undefined || claims.azp !== origin) {
        return yield* new ClerkLoginRejectedError({ reason: "wrong_origin" });
      }
      // Pending sessions have not finished a required step such as choosing an organization.
      if (claims.sts === "pending") {
        return yield* new ClerkLoginRejectedError({ reason: "pending_session" });
      }
      return claims.sub;
    },
    Effect.provideService(Jwks.Jwks, jwks),
    Effect.provideService(Signature.Signature, signature),
  );

  return ClerkLogin.of({
    signIn: Effect.fn("ClerkLogin.signIn")(function* (input) {
      const userId = yield* verify(input.token, input.origin);
      const link = yield* environmentAuth.createPairingLink({
        ttl: Duration.minutes(1),
        subject: `clerk:${userId}`,
        label: "Clerk sign-in",
      });
      return yield* environmentAuth.createBrowserSession(
        link.credential,
        input.client,
        input.previousSessionToken,
      );
    }),
  });
});

export const layer = Layer.effect(ClerkLogin, make);

/** For servers and tests that never admit Clerk sign-ins. */
export const layerDisabled = Layer.succeed(ClerkLogin, disabled);
