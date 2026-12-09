import { useAuth, useClerk } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { isManualPairingAllowed } from "@t3tools/shared/planaConfig";
import { Link } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { CheckIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { DESKTOP_DOWNLOAD_URL } from "~/branding";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "../env";
import { useAppName } from "../hooks/useAppName";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { relayEnvironmentDiscovery, sandboxEnsure } from "../state/relay";
import { useAtomCommand } from "../state/use-atom-command";
import { InstallT3Commands } from "./InstallT3Commands";
import { retryClerkLoad, useClerkLoadFailed } from "./clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "./clerk/useT3ConnectAuthPrompt";
import { CloudEnvironmentConnectRows } from "./cloud/CloudEnvironmentConnectList";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** Home screen for the hosted app before any computer is added. */
export function HostedEmptyState() {
  const cloudEnabled = hasCloudPublicConfig();
  const localEnvironmentOff = isLocalEnvironmentDisabled();
  const manualPairingAllowed = isManualPairingAllowed();
  const appName = useAppName();

  if (!localEnvironmentOff && !manualPairingAllowed) {
    return <PlanaHostedSignInState appName={appName} cloudEnabled={cloudEnabled} />;
  }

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
          <EmptyHeader>
            <EmptyTitle>
              {localEnvironmentOff ? <T>This computer is off</T> : <T>No computer connected</T>}
            </EmptyTitle>
            <EmptyDescription>
              {localEnvironmentOff ? (
                <T>Turn it back on, or connect a different computer.</T>
              ) : cloudEnabled ? (
                <T>Your agents run on your computer.</T>
              ) : (
                <T>
                  Your agents run on your computer. Start <Var>{appName}</Var> there first.
                </T>
              )}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {localEnvironmentOff ? (
              <Button render={<Link to="/settings/connections" />} size="sm">
                <T>Open Environments</T>
              </Button>
            ) : (
              <>
                {cloudEnabled ? <SandboxSetupCard /> : null}
                <ol className="w-full space-y-4 text-left">
                  {cloudEnabled ? <T3ConnectSteps /> : <PairingSteps />}
                </ol>
              </>
            )}
          </EmptyContent>
        </Empty>
      </div>
    </SidebarInset>
  );
}

function PlanaHostedSignInState({
  appName,
  cloudEnabled,
}: {
  readonly appName: string;
  readonly cloudEnabled: boolean;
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
          {cloudEnabled ? (
            <PlanaClerkSignInContent appName={appName} />
          ) : (
            <>
              <EmptyHeader>
                <EmptyTitle>
                  <T>Sign-in is unavailable on this address</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Configure a development Clerk key and Relay URL to test <Var>{appName}</Var>{" "}
                    sign-in here, or open the hosted app on its production domain.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
            </>
          )}
        </Empty>
      </div>
    </SidebarInset>
  );
}

function PlanaClerkSignInContent({ appName }: { readonly appName: string }) {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const clerk = useClerk();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  if (isSignedIn) {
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
          <SandboxSetupCard required />
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void clerk.signOut({ redirectUrl: window.location.href })}
          >
            <T>Sign out</T>
          </Button>
        </EmptyContent>
      </>
    );
  }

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
        {loadFailed ? (
          <Button size="sm" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        ) : (
          <Button size="sm" disabled={!isLoaded} onClick={openAuthPrompt}>
            <T>Sign in</T>
          </Button>
        )}
      </EmptyContent>
    </>
  );
}

/**
 * Pure projection over `sandboxEnsure` and `relayEnvironmentDiscovery`.
 * Shows a card while waking, or when sandbox ensure / relay discovery fails.
 */
function SandboxSetupCard({ required = false }: { readonly required?: boolean }) {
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

  if (ensureState._tag === "starting") {
    return (
      <div className="w-full rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
        <p className="font-medium">
          <T>Waking your workspace…</T>
        </p>
      </div>
    );
  }

  if (ensureState._tag === "failed") {
    return (
      <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
        <p className="font-medium">
          <T>Could not prepare your workspace.</T>
        </p>
        <Button size="sm" variant="outline" onClick={() => void retrySandbox(undefined)}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  if (ensureState._tag === "unavailable") {
    if (!required) return null;
    return (
      <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
        <p className="font-medium">
          <T>Cloud workspaces are unavailable on this relay.</T>
        </p>
        <Button size="sm" variant="outline" onClick={() => void retrySandbox(undefined)}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  if (required && discoveryState.offline) {
    return (
      <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
        <p className="font-medium">
          <T>You are offline. Reconnect to open your workspace.</T>
        </p>
        <Button size="sm" variant="outline" onClick={() => void refreshDiscovery(undefined)}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  if (required && discoveryState.error._tag === "Some") {
    return (
      <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
        <p className="font-medium">
          <T>Could not reach the workspace relay.</T>
        </p>
        <Button size="sm" variant="outline" onClick={() => void refreshDiscovery(undefined)}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  return null;
}

function T3ConnectSteps() {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // The connection runtime adds compatible computers by itself, which unmounts this screen.
  // A checkbox adds one it left out: a computer removed on this device earlier.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  return (
    <>
      <SetupStep number={1}>
        {loadFailed ? (
          <Button size="sm" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        ) : isSignedIn ? (
          <p className="flex items-center gap-1.5 text-muted-foreground">
            <CheckIcon className="size-4" />
            <T>Signed in</T>
          </p>
        ) : (
          <Button size="sm" disabled={!isLoaded} onClick={openAuthPrompt}>
            <T>Sign in</T>
          </Button>
        )}
      </SetupStep>
      <SetupStep number={2}>
        <RunOnComputer command="t3 connect" />
        {isSignedIn ? (
          <div className="mt-4 space-y-1.5">
            <CloudEnvironmentConnectRows
              primaryEnvironmentId={null}
              savedEnvironments={[]}
              refreshWhileEmpty
              selection={{
                selectedIds,
                onChange: (environmentId, selected) =>
                  setSelectedIds((current) => {
                    const next = new Set(current);
                    if (selected) next.add(environmentId);
                    else next.delete(environmentId);
                    return next;
                  }),
              }}
              empty={
                <p className="text-xs text-muted-foreground">
                  <T>Waiting for your computer…</T>
                </p>
              }
            />
          </div>
        ) : null}
      </SetupStep>
    </>
  );
}

function PairingSteps() {
  return (
    <>
      <SetupStep number={1}>
        <RunOnComputer command="t3 pair" />
      </SetupStep>
      <SetupStep number={2}>
        <Button render={<Link to="/settings/connections" />} size="sm">
          <T>Add pairing link</T>
        </Button>
      </SetupStep>
    </>
  );
}

function SetupStep({
  number,
  children,
}: {
  readonly number: number;
  readonly children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="w-2 shrink-0 pt-1 text-muted-foreground">{number}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function RunOnComputer({ command }: { readonly command: string }) {
  return (
    <>
      <p>
        <T>Run on your computer:</T>
      </p>
      <InstallT3Commands command={command} className="mt-2" />
      <a
        className="mt-2 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        href={DESKTOP_DOWNLOAD_URL}
        target="_blank"
        rel="noreferrer noopener"
      >
        <T>Or download the desktop app</T>
      </a>
    </>
  );
}
