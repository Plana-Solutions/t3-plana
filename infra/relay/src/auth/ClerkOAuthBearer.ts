import { createClerkClient } from "@clerk/backend";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type * as RelayConfiguration from "../Config.ts";

export class ClerkOAuthBearerRejected extends Schema.TaggedError<ClerkOAuthBearerRejected>()(
  "ClerkOAuthBearerRejected",
  { cause: Schema.Defect() },
) {}

/**
 * Seam for headless CLI and server bearer tokens, which Clerk's OAuth app still issues.
 * Depends on `clerkSecretKey` and `clerkPublishableKey`; fails when they are unset.
 */
export function verifyClerkOAuthBearerToken(
  config: RelayConfiguration.RelayConfiguration["Service"],
  token: string,
) {
  const { clerkSecretKey, clerkPublishableKey } = config;
  return Effect.tryPromise({
    try: async () => {
      if (!clerkSecretKey || !clerkPublishableKey) {
        throw new Error("Clerk OAuth verification is not configured.");
      }
      const client = createClerkClient({
        secretKey: Redacted.value(clerkSecretKey),
        publishableKey: clerkPublishableKey,
      });
      const state = await client.authenticateRequest(
        new Request(config.relayIssuer, {
          headers: { authorization: `Bearer ${token}` },
        }),
        { acceptsToken: "oauth_token" },
      );
      const auth = state.toAuth();
      if (!state.isAuthenticated || !auth.userId) {
        throw new Error("Clerk OAuth token is not authenticated.");
      }
      return { sub: auth.userId };
    },
    catch: (cause) => new ClerkOAuthBearerRejected({ cause }),
  });
}
