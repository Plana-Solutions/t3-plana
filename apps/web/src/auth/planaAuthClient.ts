import { jwtClient, organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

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

export const authClient = createAuthClient({
  baseURL: resolvePlanaAuthBaseUrl(),
  // T3's own server already owns `/api/auth/*` on any origin it serves.
  basePath: "/api/plana-auth",
  fetchOptions: { credentials: "include" },
  plugins: [organizationClient(), jwtClient()],
});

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
    orgId: data?.session.activeOrganizationId ?? null,
  };
}

export async function signOutOfPlana(): Promise<void> {
  await authClient.signOut();
  window.location.assign(SIGN_IN_PATH);
}
