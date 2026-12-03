import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { lazy, Suspense, useState } from "react";

import { peekPairingTokenFromUrl } from "../environments/primary";

import {
  HostedPairingRouteSurface,
  PairingPendingSurface,
  PairingRouteSurface,
} from "../components/auth/PairingRouteSurface";
import { Spinner } from "../components/ui/spinner";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";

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
  // Keep showing the pairing surface after it strips #token from the URL so Clerk does not hijack it.
  const [pairingMode, setPairingMode] = useState(false);

  if (!authGateState) {
    return null;
  }

  if (authGateState.status === "hosted-pairing") {
    return <HostedPairingRouteSurface />;
  }

  const hasPairingIntent =
    peekPairingTokenFromUrl() !== null || Boolean(authGateState.errorMessage);
  if (hasPairingIntent && !pairingMode) {
    setPairingMode(true);
  }

  const onAuthenticated = () => {
    // Recreate the connection so WebSocket and cached scopes use the new session cookie.
    router.history.replace("/");
    router.history.flush();
    window.location.reload();
  };

  const clerkLogin = authGateState.auth.clerkLogin;
  // A pairing link still pairs, so whoever runs the server can get in without a Clerk account.
  if (clerkLogin && !pairingMode && !hasPairingIntent) {
    return (
      <Suspense fallback={<ClerkPendingSurface />}>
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

function ClerkPendingSurface() {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Sign in`}
        description={gt`One moment while your account loads.`}
      />
      <Spinner className="mt-6" size="lg" tone="muted" />
    </StandalonePage>
  );
}

function PairRoutePendingView() {
  return <PairingPendingSurface />;
}
