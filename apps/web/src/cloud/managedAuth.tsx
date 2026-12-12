import {
  createCloudAccountService,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, type ReactNode } from "react";

import { authClient, getPlanaToken } from "../auth/planaAuthClient";
import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
  });
}

interface SessionResources {
  readonly client?: { readonly id?: string | null | undefined } | null | undefined;
  readonly user?: { readonly id: string } | null | undefined;
}

/** Feeds BetterAuth session changes to the account service, replaying the latest to new listeners. */
function createSessionSource() {
  const listeners = new Set<(resources: SessionResources) => void>();
  let latest: SessionResources = { user: undefined };
  return {
    emit(resources: SessionResources) {
      latest = resources;
      for (const listener of listeners) listener(resources);
    },
    addListener(listener: (resources: SessionResources) => void) {
      listeners.add(listener);
      listener(latest);
      return () => void listeners.delete(listener);
    },
  };
}

const sessionSource = createSessionSource();

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount(): Promise<void> {
  const [removal, tokenReset] = await Promise.all([
    runAtomCommand(appAtomRegistry, environmentCatalog.removeRelayEnvironments, undefined, {
      reportFailure: false,
      reportDefect: false,
    }),
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
  ]);
  reportAtomCommandResult(tokenReset, { label: "cloud account cleanup" });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
}

const managedRelayAccountService = createCloudAccountService<typeof sessionSource>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ accountId }) => activateManagedRelayAuthentication(accountId, getPlanaToken),
});

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  const { data, isPending, error } = authClient.useSession();
  const userId = data?.user.id ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the session source to the managed relay account service for the provider's lifetime
  useEffect(() => managedRelayAccountService.attach(sessionSource), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards BetterAuth session changes to the account service; an unreachable auth API stays unobserved so saved environments survive offline starts
  useEffect(() => {
    if (isPending || error) return;
    sessionSource.emit({ client: { id: "plana" }, user: userId === null ? null : { id: userId } });
  }, [isPending, error, userId]);
  return children;
}
