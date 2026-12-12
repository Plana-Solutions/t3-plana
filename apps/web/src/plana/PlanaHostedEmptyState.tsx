import { useAtomValue } from "@effect/atom-react";
import { T, Var } from "gt-react";
import type { ReactNode } from "react";

import { signOutOfPlana, usePlanaAuth } from "../auth/planaAuthClient";
import { openSignIn } from "../auth/signInRedirect";
import { isElectron } from "../env";
import { Button } from "../components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { relayEnvironmentDiscovery, sandboxEnsure } from "../state/relay";
import { useAtomCommand } from "../state/use-atom-command";

export function PlanaHostedEmptyState({
  appName,
  mode,
}: {
  readonly appName: string;
  readonly mode: "plana-hosted" | "plana-unconfigured";
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {appName}
            </span>
          </div>
        </WorkspacePageHeader>
        <Empty className="flex-1">
          {mode === "plana-hosted" ? (
            <PlanaSignInContent appName={appName} />
          ) : (
            <EmptyHeader>
              <EmptyTitle>
                <T>Sign-in is unavailable on this address</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Configure a Plana auth URL and Relay URL to test <Var>{appName}</Var> sign-in
                  here, or open the hosted app on its production domain.
                </T>
              </EmptyDescription>
            </EmptyHeader>
          )}
        </Empty>
      </div>
    </SidebarInset>
  );
}

function PlanaSignInContent({ appName }: { readonly appName: string }) {
  const { isLoaded, isSignedIn, orgId } = usePlanaAuth();
  const signOutButton = (
    <Button size="sm" variant="ghost" onClick={() => void signOutOfPlana()}>
      <T>Sign out</T>
    </Button>
  );

  if (!isSignedIn) {
    return (
      <>
        <EmptyHeader>
          <EmptyTitle>
            <T>
              Sign in to <Var>{appName}</Var>
            </T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Sign in with your organization account to open your workspace.</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" disabled={!isLoaded} onClick={openSignIn}>
            <T>Sign in</T>
          </Button>
        </EmptyContent>
      </>
    );
  }

  return (
    <>
      <EmptyHeader>
        <EmptyTitle>
          {orgId ? <T>Preparing your workspace</T> : <T>Waiting for organization invite</T>}
        </EmptyTitle>
        <EmptyDescription>
          {orgId ? (
            <T>Connecting to your cloud workspace…</T>
          ) : (
            <T>
              Your account is not a member of an organization yet. Ask your administrator for an
              invite, or sign in with another account.
            </T>
          )}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        {orgId ? <PlanaSandboxStatusCard /> : null}
        {signOutButton}
      </EmptyContent>
    </>
  );
}

function StatusCard({
  message,
  onRetry,
}: {
  readonly message: ReactNode;
  readonly onRetry?: () => void;
}) {
  return (
    <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
      <p className="font-medium">{message}</p>
      {onRetry ? (
        <Button size="sm" variant="outline" onClick={onRetry}>
          <T>Retry</T>
        </Button>
      ) : null}
    </div>
  );
}

/** Exhaustive projection over `sandboxEnsure` and `relayEnvironmentDiscovery`. */
function PlanaSandboxStatusCard() {
  const ensureState = useAtomValue(sandboxEnsure.stateValueAtom);
  const discoveryState = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const retrySandbox = useAtomCommand(sandboxEnsure.retry, {
    reportFailure: false,
    reportDefect: false,
  });
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
    reportDefect: false,
  });
  const retry = () => void retrySandbox(undefined);
  const refresh = () => void refreshDiscovery(undefined);

  switch (ensureState._tag) {
    case "provisioning":
      return <StatusCard message={<T>Waking your workspace…</T>} />;
    case "failed":
      return <StatusCard message={<T>Could not prepare your workspace.</T>} onRetry={retry} />;
    case "unavailable":
      return (
        <StatusCard
          message={<T>Cloud workspaces are unavailable on this relay.</T>}
          onRetry={retry}
        />
      );
    case "registered":
      return <StatusCard message={<T>Opening your workspace…</T>} onRetry={retry} />;
    case "idle":
      if (discoveryState.offline) {
        return (
          <StatusCard
            message={<T>You are offline. Reconnect to open your workspace.</T>}
            onRetry={refresh}
          />
        );
      }
      if (discoveryState.error._tag === "Some") {
        return (
          <StatusCard message={<T>Could not reach the workspace relay.</T>} onRetry={refresh} />
        );
      }
      return <StatusCard message={<T>Checking your workspace…</T>} />;
  }
}
