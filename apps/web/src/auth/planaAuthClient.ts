import { jwtClient, organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

import { resolvePlanaAuthUrl } from "./planaAuthConfig";
import { SIGN_IN_PATH } from "./signInRedirect";

export const authClient = createAuthClient({
  baseURL: resolvePlanaAuthUrl() ?? undefined,
  // T3's own server already owns `/api/auth/*` on any origin it serves.
  basePath: "/api/plana-auth",
  fetchOptions: { credentials: "include" },
  plugins: [organizationClient(), jwtClient()],
});

/** The Plana JWT (the relay and policy Worker bearer token) for the cookie session, or null when signed out. */
export async function getPlanaToken(): Promise<string | null> {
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
