import { isOrganizationShare } from "@t3tools/contracts";
import { Navigate, useLocation } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { GUEST_PAGE_PATH } from "../guestPage";
import { PlatformAdministration } from "./PlatformAdministration";
import { usePlanaAuth } from "./planaAuthClient";
import { isPlanaAuthConfigured } from "./planaAuthConfig";
import { isAuthPagePath, SIGN_IN_PATH } from "./signInRedirect";

/** The dashboard is for signed-in people only; every page but sign-in and guest links needs a session. */
export function PlanaSignInGate({ children }: { readonly children: ReactNode }) {
  if (!isPlanaAuthConfigured()) return children;
  return <ConfiguredSignInGate>{children}</ConfiguredSignInGate>;
}

function ConfiguredSignInGate({ children }: { readonly children: ReactNode }) {
  const { pathname, href } = useLocation({
    select: (location) => ({ pathname: location.pathname, href: location.href }),
  });
  const { isLoaded, isSignedIn, platformRole, impersonating, orgId, email, userId } =
    usePlanaAuth();
  const query = new URL(href, window.location.origin).searchParams;
  const publicGuest =
    pathname === GUEST_PAGE_PATH && !isOrganizationShare(query.get("share") ?? "");
  if (publicGuest || isAuthPagePath(pathname)) return children;
  const staffPage = platformRole !== "user" && query.has("platform");
  if (isSignedIn && (impersonating || !orgId || staffPage)) {
    return (
      <PlatformAdministration
        key={`${userId}-${platformRole}-${impersonating}`}
        impersonating={impersonating}
        role={platformRole}
        email={email}
        orgId={orgId}
      />
    );
  }
  if (isSignedIn) return children;
  return isLoaded ? <Navigate to={SIGN_IN_PATH} search={{ redirect: href }} replace /> : null;
}
