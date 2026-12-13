import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationInspectScope, type EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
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
    const remaining =
      session.value.expiresAt.epochMilliseconds - DateTime.nowUnsafe().epochMilliseconds;
    if (remaining <= 0) return "customer";
    const expiry = setTimeout(() => get.refreshSelf(), remaining);
    get.addFinalizer(() => clearTimeout(expiry));
    return get(customerPreview(environmentId)) ? "preview" : "inspect";
  }),
);
export const useChatViewMode = (environmentId: EnvironmentId | null) =>
  useAtomValue(chatViewMode(environmentId));
