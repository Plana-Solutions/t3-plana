import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { adminClient, jwtClient, organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import * as Effect from "effect/Effect";

import { isPlanaAuthConfigured, resolvePlanaAuthUrl } from "./planaAuthConfig";
import { SIGN_IN_PATH } from "./signInRedirect";

// BetterAuth's client constructor rejects non-HTTP origins such as Electron's `t3code://app` or
// `file://` when `VITE_PLANA_AUTH_URL` is unset. Keep a reserved placeholder URL so importing this
// module in desktop builds never throws before auth guards run.
const UNCONFIGURED_AUTH_ORIGIN = "https://plana-auth.invalid";

export function resolvePlanaAuthBaseUrl(
  configuredUrl: string | null = resolvePlanaAuthUrl(),
  windowOrigin: string | undefined = typeof window === "undefined"
    ? undefined
    : window.location.origin,
): string {
  if (configuredUrl !== null) return configuredUrl;
  if (windowOrigin !== undefined && /^https?:\/\//iu.test(windowOrigin)) {
    return windowOrigin;
  }
  return UNCONFIGURED_AUTH_ORIGIN;
}

// Better Auth issues a JWT with get-session. Only that exact session response may
// supply the relay's first token. The relay owns token caching and renewal.
const sessionTokens = new WeakMap<object, string>();

export const authClient = createAuthClient({
  baseURL: resolvePlanaAuthBaseUrl(),
  // T3's own server already owns `/api/auth/*` on any origin it serves.
  basePath: "/api/plana-auth",
  fetchOptions: {
    credentials: "include",
    onSuccess({ response, data }) {
      const token = response.headers.get("set-auth-jwt");
      if (token && data && typeof data === "object") {
        sessionTokens.set(data, token);
      }
    },
  },
  plugins: [adminClient(), organizationClient(), jwtClient()],
});

export async function getPlanaRelayToken(accountId: string): Promise<string | null> {
  const session: ReturnType<typeof authClient.useSession> | undefined =
    authClient.$store.atoms.session?.get();
  if (!session?.data || session.data.user.id !== accountId) return null;
  const initial = sessionTokens.get(session.data);
  if (initial) {
    sessionTokens.delete(session.data);
    const claims = Effect.runSync(decodeRelayJwt(initial).pipe(Effect.orElseSucceed(() => null)));
    if (
      claims?.sub === accountId &&
      typeof claims.exp === "number" &&
      claims.exp * 1_000 > Date.now() + 5_000
    ) {
      return initial;
    }
  }
  return getPlanaToken();
}

/** The Plana JWT (the relay and policy Worker bearer token) for the cookie session, or null when signed out. */
export async function getPlanaToken(): Promise<string | null> {
  if (!isPlanaAuthConfigured()) return null;
  const { data } = await authClient.token();
  return data?.token ?? null;
}

export function usePlanaAuth() {
  const { data, isPending } = authClient.useSession();
  return {
    isLoaded: !isPending,
    isSignedIn: data !== null && data !== undefined,
    userId: data?.user.id ?? null,
    email: data?.user.email ?? null,
    platformRole: data?.user.role ?? "user",
    preview: Boolean(data?.session.impersonatedBy),
    companyRole:
      data?.session &&
      "activeOrganizationRole" in data.session &&
      typeof data.session.activeOrganizationRole === "string"
        ? data.session.activeOrganizationRole
        : null,
    orgId: data?.session.activeOrganizationId ?? null,
  };
}

export async function signOutOfPlana(): Promise<void> {
  await authClient.signOut();
  window.location.assign(SIGN_IN_PATH);
}
