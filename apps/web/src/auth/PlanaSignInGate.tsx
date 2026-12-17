import { isOrganizationShare } from "@t3tools/contracts";
import { Navigate, useLocation } from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import { GUEST_PAGE_PATH } from "../guestPage";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { ImpersonationBar, PlatformAdministration } from "./PlatformAdministration";
import { reloadPlatformAccount, usePlanaAuth } from "./planaAuthClient";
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
  const { isLoaded, isSignedIn, platformRole, impersonationEndsAt, orgId, email, userId } =
    usePlanaAuth();
  const expired = useDeadlinePassed(impersonationEndsAt ?? null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Disconnect the customer workspace at Better Auth's session deadline.
  useEffect(() => {
    if (expired) void reloadPlatformAccount("/?platform");
  }, [expired]);
  if (expired) return null;
  const query = new URL(href, window.location.origin).searchParams;
  const publicGuest =
    pathname === GUEST_PAGE_PATH && !isOrganizationShare(query.get("share") ?? "");
  if (isSignedIn && impersonationEndsAt != null) {
    return (
      <div className="flex h-full flex-col">
        <ImpersonationBar email={email} />
        <div className="min-h-0 flex-1 [contain:layout] [&_[data-slot=sidebar-wrapper]]:h-full! [&_[data-slot=sidebar-container]]:h-full">
          {orgId || publicGuest || isAuthPagePath(pathname) ? (
            children
          ) : (
            <PlatformAdministration role={platformRole} email={email} orgId={orgId} />
          )}
        </div>
      </div>
    );
  }
  if (publicGuest || isAuthPagePath(pathname)) return children;
  const staffPage = platformRole !== "user" && query.has("platform");
  if (isSignedIn && (!orgId || staffPage)) {
    return (
      <PlatformAdministration
        key={`${userId}-${platformRole}`}
        role={platformRole}
        email={email}
        orgId={orgId}
      />
    );
  }
  if (isSignedIn) return children;
  return isLoaded ? <Navigate to={SIGN_IN_PATH} search={{ redirect: href }} replace /> : null;
}
