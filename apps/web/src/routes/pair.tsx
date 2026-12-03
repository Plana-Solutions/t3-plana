import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { peekPairingTokenFromUrl } from "../environments/primary";

import {
  HostedPairingRouteSurface,
  PairingPendingSurface,
  PairingRouteSurface,
} from "../components/auth/PairingRouteSurface";

const ClerkLoginSurface = lazy(() => import("../components/clerk/ClerkLoginSurface"));

export const Route = createFileRoute("/pair")({
  beforeLoad: async ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status === "hosted-pairing") {
      return {
        authGateState,
      };
    }

    if (
      authGateState.status === "authenticated" ||
      authGateState.status === "hosted-static" ||
      authGateState.status === "guest"
    ) {
      throw redirect({ to: "/", replace: true });
    }
    return {
      authGateState,
    };
  },
  component: PairRouteView,
  pendingComponent: PairRoutePendingView,
});

function PairRouteView() {
  const router = useRouter();
  const { authGateState } = Route.useRouteContext();

  if (!authGateState) {
    return null;
  }

  if (authGateState.status === "hosted-pairing") {
    return <HostedPairingRouteSurface />;
  }

  const onAuthenticated = () => {
    // Recreate the connection so WebSocket and cached scopes use the new session cookie.
    router.history.replace("/");
    router.history.flush();
    window.location.reload();
  };

  const clerkLogin = authGateState.auth.clerkLogin;
  // A pairing link still pairs, so whoever runs the server can get in without a Clerk account.
  if (clerkLogin && !peekPairingTokenFromUrl()) {
    return (
      <Suspense fallback={<PairingPendingSurface />}>
        <ClerkLoginSurface
          publishableKey={clerkLogin.publishableKey}
          onAuthenticated={onAuthenticated}
        />
      </Suspense>
    );
  }

  return (
    <PairingRouteSurface
      auth={authGateState.auth}
      onAuthenticated={onAuthenticated}
      {...(authGateState.errorMessage ? { initialErrorMessage: authGateState.errorMessage } : {})}
    />
  );
}

function PairRoutePendingView() {
  return <PairingPendingSurface />;
}
