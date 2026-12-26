import { useAtomValue } from "@effect/atom-react";
import { T, Var } from "gt-react";
import type { ReactNode } from "react";

import { signOutOfPlana } from "../auth/planaAuthClient";
import { Button } from "../components/ui/button";
import { EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { relayEnvironmentDiscovery, sandboxEnsure } from "../state/relay";
import { useAtomCommand } from "../state/use-atom-command";

export function PlanaHostedEmptyState({
  appName,
  configured,
}: {
  readonly appName: string;
  readonly configured: boolean;
}) {
  if (configured) return <PlanaSignInContent />;
  return (
    <EmptyHeader>
      <EmptyTitle>
        <T>Sign-in is unavailable on this address</T>
      </EmptyTitle>
      <EmptyDescription>
        <T>
          Open <Var>{appName}</Var> using the link from your organization.
        </T>
      </EmptyDescription>
    </EmptyHeader>
  );
}

// PlanaSignInGate only lets a signed-in member of an organization reach this screen.
function PlanaSignInContent() {
  return (
    <>
      <EmptyHeader>
        <EmptyTitle>
          <T>Preparing your workspace</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Connecting to your cloud workspace…</T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <PlanaSandboxStatusCard />
        <Button size="sm" variant="ghost" onClick={() => void signOutOfPlana()}>
          <T>Sign out</T>
        </Button>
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
          message={<T>Workspaces are unavailable. Contact your administrator.</T>}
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
          <StatusCard
            message={<T>Could not connect to your workspace. Try again.</T>}
            onRetry={refresh}
          />
        );
      }
      return <StatusCard message={<T>Checking your workspace…</T>} />;
  }
}
