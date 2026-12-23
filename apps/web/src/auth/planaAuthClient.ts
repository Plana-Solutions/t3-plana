import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { adminClient, jwtClient, organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import * as Effect from "effect/Effect";

import { clearWebAccessTokenStore } from "../cloud/managedRelayLayer";
import { clearPresignCache } from "../plana/projectSidebarState";
import { clearCachedSidebar } from "../plana/sidebarCache";
import { isPlanaAuthConfigured, resolvePlanaAuthUrl } from "./planaAuthConfig";
import { SIGN_IN_PATH } from "./signInRedirect";

declare global {
  interface Window {
    __planaSessionPreflight?: {
      readonly url: string;
      readonly expiresAt: number;
      readonly response: Promise<Response | null>;
    };
  }
}

function consumeSessionPreflight(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> | null {
  if (typeof window === "undefined") return null;
  const pending = window.__planaSessionPreflight;
  if (!pending) return null;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET") return null;
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (pending.url !== url || Date.now() > pending.expiresAt) {
    if (Date.now() > pending.expiresAt) delete window.__planaSessionPreflight;
    return null;
  }
  delete window.__planaSessionPreflight;
  return pending.response.then((res) => res ?? globalThis.fetch(input, init));
}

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
    customFetchImpl: (input, init) =>
      consumeSessionPreflight(input, init) ?? globalThis.fetch(input, init),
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
  if (!session?.data?.session.activeOrganizationId || session.data.user.id !== accountId)
    return null;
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
  // Another tab can switch the cookie identity while this relay is still connected.
  const refreshed = await getPlanaToken();
  if (!refreshed) return null;
  const claims = Effect.runSync(decodeRelayJwt(refreshed).pipe(Effect.orElseSucceed(() => null)));
  return claims?.sub === accountId ? refreshed : null;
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
    impersonationEndsAt: data?.session.impersonatedBy ? data.session.expiresAt.getTime() : null,
    orgId: data?.session.activeOrganizationId ?? null,
  };
}

export async function signOutOfPlana(): Promise<void> {
  clearCachedSidebar();
  clearPresignCache();
  clearWebAccessTokenStore();
  await authClient.signOut();
  window.location.assign(SIGN_IN_PATH);
}

// Reload to discard organization and sidebar state held under the previous identity.
export async function reloadPlatformAccount(path: "/" | "/?platform") {
  clearCachedSidebar();
  clearPresignCache();
  clearWebAccessTokenStore();
  try {
    const relay = await import("../cloud/managedAuth");
    relay.deactivateManagedRelayAuthentication();
    await relay.cleanUpManagedRelayAccount();
  } finally {
    window.location.replace(path);
  }
}
