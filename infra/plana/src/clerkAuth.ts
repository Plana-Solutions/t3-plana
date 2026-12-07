import { verifyToken } from "@clerk/backend";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** Clerk's built-in organization admin role key. */
export const CLERK_ORG_ADMIN_ROLE = "org:admin";

/** What the policy gate reads from a verified Clerk token. */
export interface ClerkOrgClaims {
  readonly userId: string;
  /** Null when the session had no active organization, or the JWT template lacks the claim. */
  readonly orgId: string | null;
  readonly orgRole: string | null;
}

export class ClerkTokenRejected extends Schema.TaggedError<ClerkTokenRejected>()(
  "ClerkTokenRejected",
  { cause: Schema.Defect() },
) {}

export type ClerkTokenVerifier = (
  token: string,
) => Effect.Effect<ClerkOrgClaims, ClerkTokenRejected>;

export interface ClerkVerifierConfig {
  /** Fetches Clerk's signing keys. Either this or `jwtKey` is required. */
  readonly secretKey?: Redacted.Redacted<string> | undefined;
  /** The instance's PEM public key, for verification with no network call. */
  readonly jwtKey?: Redacted.Redacted<string> | undefined;
  /** The `aud` the JWT template sets, the same value the relay checks. */
  readonly audience: string;
}

const hasExpectedAudience = (audience: unknown, expected: string): boolean =>
  typeof audience === "string"
    ? audience === expected
    : Array.isArray(audience) && audience.some((entry) => entry === expected);

const stringClaim = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/**
 * Verifies a Clerk JWT-template token the way the relay does (`verifyToken` plus an explicit
 * audience match, because `verifyToken` accepts a token that has no `aud` at all).
 */
export const makeClerkTokenVerifier =
  (config: ClerkVerifierConfig): ClerkTokenVerifier =>
  (token) =>
    Effect.tryPromise({
      try: () =>
        verifyToken(token, {
          ...(config.secretKey ? { secretKey: Redacted.value(config.secretKey) } : {}),
          ...(config.jwtKey ? { jwtKey: Redacted.value(config.jwtKey) } : {}),
          audience: config.audience,
        }),
      catch: (cause) => new ClerkTokenRejected({ cause }),
    }).pipe(
      Effect.flatMap((claims) => {
        const userId = stringClaim(claims.sub);
        if (userId === null || !hasExpectedAudience(claims.aud, config.audience)) {
          return Effect.fail(new ClerkTokenRejected({ cause: "missing_policy_audience" }));
        }
        const extra: Readonly<Record<string, unknown>> = claims;
        return Effect.succeed({
          userId,
          orgId: stringClaim(extra.org_id),
          orgRole: stringClaim(extra.org_role),
        });
      }),
      Effect.withSpan("PolicyHttp.verifyClerkToken"),
    );
