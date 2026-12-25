import { EnvironmentId } from "@t3tools/contracts";
import { Discovery, SandboxEnsure } from "@t3tools/client-runtime/relay";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";

const {
  mockUsePlanaAuth,
  mockSignOut,
  mockOpenSignIn,
  mockHasCloudPublicConfig,
  mockIsLocalEnvironmentDisabled,
  mockIsManualPairingAllowed,
  mockRetrySandbox,
  mockRefreshDiscovery,
} = vi.hoisted(() => ({
  mockUsePlanaAuth: vi.fn<() => { isLoaded: boolean; isSignedIn: boolean; orgId: string | null }>(),
  mockSignOut: vi.fn<() => Promise<void>>(),
  mockOpenSignIn: vi.fn<() => void>(),
  mockHasCloudPublicConfig: vi.fn<() => boolean>(),
  mockIsLocalEnvironmentDisabled: vi.fn<() => boolean>(),
  mockIsManualPairingAllowed: vi.fn<() => boolean>(),
  mockRetrySandbox: vi.fn<() => Promise<{ _tag: "Success"; value: undefined }>>(),
  mockRefreshDiscovery: vi.fn<() => Promise<{ _tag: "Success"; value: undefined }>>(),
}));

const sandboxStateAtom = Atom.make<SandboxEnsure.SandboxEnsureState>(
  SandboxEnsure.IDLE_SANDBOX_ENSURE_STATE,
);
const discoveryStateAtom = Atom.make<Discovery.RelayEnvironmentDiscoveryState>(
  Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
);

vi.mock("../auth/planaAuthClient", () => ({
  usePlanaAuth: () => mockUsePlanaAuth(),
  signOutOfPlana: () => mockSignOut(),
}));

vi.mock("../auth/signInRedirect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth/signInRedirect")>()),
  openSignIn: () => mockOpenSignIn(),
}));

vi.mock("~/cloud/publicConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/cloud/publicConfig")>()),
  hasCloudPublicConfig: () => mockHasCloudPublicConfig(),
}));

vi.mock("../localEnvironment", () => ({
  isLocalEnvironmentDisabled: () => mockIsLocalEnvironmentDisabled(),
}));

vi.mock("@t3tools/shared/planaConfig", () => ({
  isManualPairingAllowed: () => mockIsManualPairingAllowed(),
}));

vi.mock("../hooks/useAppName", () => ({
  useAppName: () => "Plana",
}));

vi.mock("../state/relay", () => ({
  sandboxEnsure: {
    get stateValueAtom() {
      return sandboxStateAtom;
    },
    retry: { _tag: "mock-sandbox-retry" },
  },
  relayEnvironmentDiscovery: {
    get stateValueAtom() {
      return discoveryStateAtom;
    },
    refresh: { _tag: "mock-discovery-refresh" },
  },
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly _tag?: string }) => {
    if (command?._tag === "mock-sandbox-retry") return mockRetrySandbox;
    if (command?._tag === "mock-discovery-refresh") return mockRefreshDiscovery;
    return vi.fn();
  },
}));

import { HostedEmptyState } from "./HostedEmptyState";
import { SidebarProvider } from "./ui/sidebar";

function HostedEmptyStateHarness() {
  return (
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <HostedEmptyState />
      </SidebarProvider>
    </AppAtomRegistryProvider>
  );
}

function resetHostedEmptyStateMocks() {
  vi.clearAllMocks();
  mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: false, orgId: null });
  mockSignOut.mockResolvedValue(undefined);
  mockHasCloudPublicConfig.mockReturnValue(true);
  mockIsLocalEnvironmentDisabled.mockReturnValue(false);
  mockIsManualPairingAllowed.mockReturnValue(false);
  mockRetrySandbox.mockResolvedValue({ _tag: "Success", value: undefined });
  mockRefreshDiscovery.mockResolvedValue({ _tag: "Success", value: undefined });
  appAtomRegistry.set(sandboxStateAtom, SandboxEnsure.IDLE_SANDBOX_ENSURE_STATE);
  appAtomRegistry.set(discoveryStateAtom, Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
}

describe("HostedEmptyState", () => {
  it("prompts to sign in when signed out and never shows manual t3 pair instructions", async () => {
    resetHostedEmptyStateMocks();
    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect.element(page.getByText("Sign in to Plana")).toBeVisible();
    await expect.element(page.getByText("t3 pair")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Sign in" }).click();
    expect(mockOpenSignIn).toHaveBeenCalledTimes(1);
  });

  it("shows waking workspace card while sandbox ensure is starting", async () => {
    resetHostedEmptyStateMocks();
    mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: true, orgId: "org-acme" });
    appAtomRegistry.set(sandboxStateAtom, {
      _tag: "provisioning",
      environmentId: EnvironmentId.make("sandbox-1"),
    });

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect.element(page.getByText("Preparing your workspace")).toBeVisible();
    await expect.element(page.getByText("Waking your workspace…")).toBeVisible();
  });

  it("shows opening workspace card when sandbox is registered", async () => {
    resetHostedEmptyStateMocks();
    mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: true, orgId: "org-acme" });
    appAtomRegistry.set(sandboxStateAtom, {
      _tag: "registered",
      environmentId: EnvironmentId.make("sandbox-1"),
    });

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect.element(page.getByText("Opening your workspace…")).toBeVisible();
  });

  it("shows failed card with working Retry button when sandbox ensure fails", async () => {
    resetHostedEmptyStateMocks();
    mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: true, orgId: "org-acme" });
    appAtomRegistry.set(sandboxStateAtom, {
      _tag: "failed",
      error: new ConnectionTransientError({
        reason: "relay-unavailable",
        detail: "Relay returned 503.",
      }),
    });

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect.element(page.getByText("Could not prepare your workspace.")).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    expect(mockRetrySandbox).toHaveBeenCalledTimes(1);
  });

  it("shows unavailable card with working Retry button when relay disables sandboxes", async () => {
    resetHostedEmptyStateMocks();
    mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: true, orgId: "org-acme" });
    appAtomRegistry.set(sandboxStateAtom, { _tag: "unavailable" });

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect
      .element(page.getByText("Workspaces are unavailable. Contact your administrator."))
      .toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    expect(mockRetrySandbox).toHaveBeenCalledTimes(1);
  });

  it("shows discovery error card with working Retry button when relay discovery fails", async () => {
    resetHostedEmptyStateMocks();
    mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: true, orgId: "org-acme" });
    appAtomRegistry.set(discoveryStateAtom, {
      ...Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
      error: Option.some(
        new ConnectionTransientError({
          reason: "relay-unavailable",
          detail: "Relay unreachable.",
        }),
      ),
    });

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect
      .element(page.getByText("Could not connect to your workspace. Try again."))
      .toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    expect(mockRefreshDiscovery).toHaveBeenCalledTimes(1);
  });

  it("shows waiting for organization invite when signed in with zero organizations", async () => {
    resetHostedEmptyStateMocks();
    mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: true, orgId: null });
    appAtomRegistry.set(sandboxStateAtom, {
      _tag: "provisioning",
      environmentId: EnvironmentId.make("sandbox-1"),
    });

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect.element(page.getByText("Waiting for organization invite")).toBeVisible();
    await expect.element(page.getByText("Waking your workspace…")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Sign out" }).click();
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it("fails loudly when cloud config is unavailable and never falls back to t3 pair", async () => {
    resetHostedEmptyStateMocks();
    mockHasCloudPublicConfig.mockReturnValue(false);

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await expect.element(page.getByText("Sign-in is unavailable on this address")).toBeVisible();
    await expect.element(page.getByText("t3 pair")).not.toBeInTheDocument();
  });

  it("signs out when clicking Sign out while signed in", async () => {
    resetHostedEmptyStateMocks();
    mockUsePlanaAuth.mockReturnValue({ isLoaded: true, isSignedIn: true, orgId: "org-acme" });

    await using _screen = await render(<HostedEmptyStateHarness />, { router: "/" });

    await page.getByRole("button", { name: "Sign out" }).click();
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it.each([
    [true, false, false, "This computer is off"],
    [true, true, false, "This computer is off"],
    [true, false, true, "This computer is off"],
    [true, true, true, "This computer is off"],
    [false, false, false, "Sign-in is unavailable on this address"],
    [false, true, false, "Sign in to Plana"],
    [false, false, true, "Add pairing link"],
    [false, true, true, "Your agents run on your computer."],
  ] as const)(
    "local off %s, cloud %s, manual pairing %s shows %s",
    async (off, cloud, pairing, text) => {
      resetHostedEmptyStateMocks();
      mockIsLocalEnvironmentDisabled.mockReturnValue(off);
      mockHasCloudPublicConfig.mockReturnValue(cloud);
      mockIsManualPairingAllowed.mockReturnValue(pairing);
      await using screen = await render(<HostedEmptyStateHarness />);
      await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    },
  );
});
