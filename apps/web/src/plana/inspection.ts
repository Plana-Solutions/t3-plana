import { useAtomValue } from "@effect/atom-react";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { AuthOrchestrationInspectScope, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { environmentSession, sessionHasScope } from "../state/session";

export const customerPreview = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(`plana:customer-preview:${environmentId}`)),
);

export const chatViewMode = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (!isPlanaAuthConfigured()) return "standard";
    if (!environmentId) return "customer";
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (
      session._tag !== "Success" ||
      !session.value.expiresAt ||
      !sessionHasScope(session, AuthOrchestrationInspectScope)
    )
      return "customer";
    const expiry = deadlineStore(session.value.expiresAt.epochMilliseconds);
    if (expiry.getSnapshot()) return "customer";
    get.addFinalizer(expiry.subscribe(() => get.refreshSelf()));
    return get(customerPreview(environmentId)) ? "preview" : "inspect";
  }),
);
export const useChatViewMode = (environmentId: EnvironmentId | null) =>
  useAtomValue(chatViewMode(environmentId));
