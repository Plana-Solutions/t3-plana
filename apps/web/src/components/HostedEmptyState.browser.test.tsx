import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts";
import type { SandboxEnsureResult } from "@t3tools/contracts/sandbox";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";

const testState = vi.hoisted(() => ({
  listed: [] as Array<string>,
  ensure: null as unknown as () => Promise<unknown>,
  refreshDiscovery: null as unknown as () => Promise<unknown>,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useRelayEnvironmentDiscovery: (() => ({
    environments: new Map(testState.listed.map((environmentId) => [environmentId, {}])),
    refreshing: false,
    offline: false,
    error: Option.none(),
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label: string }) => {
    if (command.label === "web:managed-relay:ensure-sandbox") return testState.ensure;
    if (command.label === "relay-environment-discovery:refresh-after-mutation") {
      return testState.refreshDiscovery;
    }
    throw new Error(`Unexpected command ${command.label}`);
  }) as never,
}));

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { SandboxSetupCard } from "./HostedEmptyState";

const workspaceId = EnvironmentId.make("workspace");
const laptopId = EnvironmentId.make("laptop");

function setup(options: {
  readonly listed: ReadonlyArray<EnvironmentId>;
  readonly answer: SandboxEnsureResult;
}) {
  testState.listed = [...options.listed];
  testState.ensure = vi.fn(() => Promise.resolve({ _tag: "Success", value: options.answer }));
  testState.refreshDiscovery = vi.fn(() => Promise.resolve({ _tag: "Success" }));
  appAtomRegistry.set(managedRelaySessionAtom, {
    accountId: "account-1",
    readClerkToken: () => Effect.succeed(null),
  });
  return { [Symbol.dispose]: () => appAtomRegistry.set(managedRelaySessionAtom, null) };
}

function card() {
  return (
    <AppAtomRegistryProvider>
      <SandboxSetupCard />
    </AppAtomRegistryProvider>
  );
}

describe("SandboxSetupCard", () => {
  it("lists the account's machines again when the ready workspace is not among them", async () => {
    // Another machine is listed, so the connect list has stopped asking on its own.
    using _session = setup({
      listed: [laptopId],
      answer: { status: "ready", environmentId: workspaceId },
    });
    await using _screen = await render(card());

    await vi.waitFor(() => expect(testState.refreshDiscovery).toHaveBeenCalledTimes(1));
  });

  it("leaves the list alone when it already holds the ready workspace", async () => {
    using _session = setup({
      listed: [laptopId, workspaceId],
      answer: { status: "ready", environmentId: workspaceId },
    });
    await using screen = await render(card());

    await vi.waitFor(() => expect(testState.ensure).toHaveBeenCalledTimes(1));
    // Rendering again runs after the ensure answer was handled.
    await screen.rerender(card());
    expect(testState.refreshDiscovery).not.toHaveBeenCalled();
  });

  it("does not list again while the workspace still starts", async () => {
    using _session = setup({
      listed: [],
      answer: { status: "starting", environmentId: workspaceId },
    });
    await using screen = await render(card());

    await expect.element(screen.getByText("Your workspace is being prepared")).toBeVisible();
    expect(testState.refreshDiscovery).not.toHaveBeenCalled();
  });

  it("shows the approval code inside the translated sentence", async () => {
    using _session = setup({
      listed: [],
      answer: {
        status: "needs_approval",
        environmentId: workspaceId,
        verificationUri: "https://clerk.example/device",
        userCode: "ABCD-EFGH",
      },
    });
    await using screen = await render(card(), { locale: "ja" });

    await expect.element(screen.getByText("ABCD-EFGH", { exact: true })).toBeVisible();
    expect(screen.container.querySelector("code")?.textContent).toBe("ABCD-EFGH");
  });
});
