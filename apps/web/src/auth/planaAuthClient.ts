import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

import { resolvePlanaAuthUrl } from "./planaAuthConfig";

export const authClient = createAuthClient({
  baseURL: resolvePlanaAuthUrl() ?? undefined,
  fetchOptions: { credentials: "include" },
  plugins: [organizationClient()],
});

/** The Plana JWT (the relay and policy Worker bearer token) for the cookie session, or null when signed out. */
export async function getPlanaToken(): Promise<string | null> {
  const { data } = await authClient.$fetch<{ readonly token: string }>("/token", {
    method: "GET",
  });
  return data?.token ?? null;
}

export function usePlanaAuth() {
  const { data, isPending } = authClient.useSession();
  return {
    isLoaded: !isPending,
    isSignedIn: data !== null && data !== undefined,
    userId: data?.user.id ?? null,
    email: data?.user.email ?? null,
  };
}

export async function signOutOfPlana(): Promise<void> {
  await authClient.signOut();
  window.location.assign("/sign-in");
}
