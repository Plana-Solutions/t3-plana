import "../index.css";
import {
  AuthOrchestrationInspectScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
  EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { DeveloperSettings } from "./DeveloperSettings";
import { chatViewMode } from "./inspection";

const state = vi.hoisted(() => ({
  sessions: new Map<
    EnvironmentId,
    Atom.Writable<AsyncResult.AsyncResult<AuthSessionState, Error>>
  >(),
}));
vi.mock("../auth/planaAuthConfig", async (original) => ({
  ...(await original<typeof import("../auth/planaAuthConfig")>()),
  isPlanaAuthConfigured: () => true,
}));
vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => ({
      ...actual.createEnvironmentSessionAtoms(...args),
      sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
    })) as typeof actual.createEnvironmentSessionAtoms,
  };
});

it("limits customer preview to the inspecting session and hides it on revocation", async () => {
  const environmentId = EnvironmentId.make("internal");
  const session = Atom.make<AsyncResult.AsyncResult<AuthSessionState, Error>>(
    AsyncResult.initial(),
  );
  state.sessions.set(environmentId, session);
  const grant = (inspect: boolean, minutes = 10) =>
    act(() => {
      appAtomRegistry.set(
        session,
        AsyncResult.success({
          authenticated: true,
          expiresAt: DateTime.add(DateTime.nowUnsafe(), { minutes }),
          permissions: inspect
            ? [AuthOrchestrationReadScope, AuthOrchestrationInspectScope]
            : [AuthOrchestrationReadScope],
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "t3_session",
          },
        }),
      );
    });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <DeveloperSettings environmentId={environmentId} />
    </AppAtomRegistryProvider>,
  );
  const toggle = screen.getByRole("switch", { name: "Preview customer experience" });
  await expect.element(toggle).not.toBeInTheDocument();
  await grant(false);
  await expect.element(toggle).not.toBeInTheDocument();
  await grant(true, -1);
  await expect.element(toggle).not.toBeInTheDocument();
  await grant(true);
  await expect.element(toggle).not.toBeChecked();
  await toggle.click();
  await expect.element(toggle).toBeChecked();
  expect(appAtomRegistry.get(chatViewMode(environmentId))).toBe("preview");
  await toggle.click();
  expect(appAtomRegistry.get(chatViewMode(environmentId))).toBe("inspect");
  await grant(false);
  await expect.element(toggle).not.toBeInTheDocument();
  expect(appAtomRegistry.get(chatViewMode(environmentId))).toBe("customer");
  {
    using _timers = fakeTimers();
    await grant(true);
    expect(appAtomRegistry.get(chatViewMode(environmentId))).toBe("inspect");
    await act(() => {
      vi.advanceTimersByTime(10 * 60_000);
    });
    expect(appAtomRegistry.get(chatViewMode(environmentId))).toBe("customer");
  }
  await expect.element(toggle).not.toBeInTheDocument();
});
