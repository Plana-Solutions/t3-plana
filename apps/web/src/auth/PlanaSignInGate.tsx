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
  const { isLoaded, isSignedIn, platformRole, preview, orgId, email, companyRole } = usePlanaAuth();
  const staffPage =
    platformRole !== "user" && new URL(href, window.location.origin).searchParams.has("platform");
  if (isSignedIn && (preview || (!isAuthPagePath(pathname) && (!orgId || staffPage)))) {
    return (
      <PlatformAdministration
        key={email}
        role={platformRole}
        email={email}
        preview={preview}
        companyRole={companyRole}
        orgId={orgId}
      />
    );
  }
  if (
    (pathname === GUEST_PAGE_PATH &&
      !isOrganizationShare(
        new URL(href, window.location.origin).searchParams.get("share") ?? "",
      )) ||
    isAuthPagePath(pathname) ||
    isSignedIn
  )
    return children;
  return isLoaded ? <Navigate to={SIGN_IN_PATH} search={{ redirect: href }} replace /> : null;
}
