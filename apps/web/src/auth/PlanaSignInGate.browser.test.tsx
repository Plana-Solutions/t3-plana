import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { PlanaSignInGate } from "./PlanaSignInGate";

const auth = vi.hoisted(() => ({
  location: { pathname: "/", href: "/" },
  role: "support",
  orgId: null as string | null,
  impersonating: false,
  banUser: vi.fn().mockResolvedValue({ error: null }),
  impersonateUser: vi.fn(),
  stopImpersonating: vi.fn(),
  listUsers: vi.fn(),
}));
vi.mock("./planaAuthConfig", () => ({ isPlanaAuthConfigured: () => true }));
vi.mock("./planaAuthClient", () => ({
  usePlanaAuth: () => ({
    isLoaded: true,
    isSignedIn: true,
    email: "staff@example.com",
    orgId: auth.orgId,
    platformRole: auth.role,
    impersonating: auth.impersonating,
  }),
  authClient: { admin: auth },
  reloadPlatformAccount: vi.fn(),
  signOutOfPlana: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useLocation: () => auth.location,
}));

vi.mock("../plana/PlanaOrganizationMembers", () => ({
  PlanaOrganizationMembers: () => <div>Company members</div>,
}));

it("keeps the workspace unmounted during staff lookup and native impersonation", async () => {
  const workspace = vi.fn(() => <div>workspace</div>);
  const Workspace = workspace;
  auth.listUsers.mockResolvedValue({
    data: {
      users: [
        {
          id: "customer",
          name: "Anna",
          email: "anna@example.com",
          emailVerified: true,
          role: "user",
        },
      ],
    },
  });
  await using screen = await render(
    <PlanaSignInGate>
      <Workspace />
    </PlanaSignInGate>,
  );
  await screen.getByRole("textbox").fill("anna@example.com");
  await screen.getByRole("button", { name: "Search" }).click();
  await expect.element(screen.getByText("Anna · anna@example.com")).toBeVisible();
  expect(screen.getByText("Sign in as customer").query()).toBeNull();
  auth.location = { pathname: "/guest", href: "/guest?share=public" };
  await screen.rerender(
    <PlanaSignInGate>
      <div>Public guest</div>
    </PlanaSignInGate>,
  );
  await expect.element(screen.getByText("Public guest")).toBeVisible();
  auth.location.href = "/guest?share=org_1234567890123456789012";
  await screen.rerender(
    <PlanaSignInGate>
      <Workspace />
    </PlanaSignInGate>,
  );
  await expect.element(screen.getByRole("textbox")).toBeVisible();
  auth.location = { pathname: "/", href: "/" };
  auth.role = "admin";
  auth.impersonateUser.mockResolvedValue({ error: null });
  auth.stopImpersonating.mockResolvedValue({ error: null });
  await screen.rerender(
    <PlanaSignInGate>
      <Workspace />
    </PlanaSignInGate>,
  );
  await screen.getByRole("textbox").fill("anna@example.com");
  await screen.getByRole("button", { name: "Search" }).click();
  await screen.getByRole("button", { name: "Ban user" }).click();
  expect(auth.banUser).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Confirm" }).click();
  expect(auth.banUser).toHaveBeenCalledWith({ userId: "customer" });
  await screen.getByRole("button", { name: "Sign in as customer" }).click();
  expect(auth.impersonateUser).toHaveBeenCalledWith({ userId: "customer" });
  auth.impersonating = true;
  auth.orgId = "customer";
  auth.role = "user";
  await screen.rerender(
    <PlanaSignInGate>
      <Workspace />
    </PlanaSignInGate>,
  );
  await expect.element(screen.getByText("Company members")).toBeVisible();
  await screen.getByRole("button", { name: "Return to my account" }).click();
  expect(auth.stopImpersonating).toHaveBeenCalledOnce();
  auth.impersonating = false;
  auth.orgId = null;
  auth.role = "user";
  await screen.rerender(
    <PlanaSignInGate>
      <Workspace />
    </PlanaSignInGate>,
  );
  await expect.element(screen.getByText(/Ask your administrator/)).toBeVisible();
  expect(workspace).not.toHaveBeenCalled();
  auth.orgId = "customer";
  await screen.rerender(
    <PlanaSignInGate>
      <Workspace />
    </PlanaSignInGate>,
  );
  await expect.element(screen.getByText("workspace")).toBeVisible();
});
