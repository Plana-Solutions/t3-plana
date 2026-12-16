import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { PlanaSignInGate } from "./PlanaSignInGate";

const auth = vi.hoisted(() => ({
  location: { pathname: "/", href: "/" },
  role: "support",
  orgId: null as string | null,
  preview: vi.fn(),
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
  }),
  authClient: { $fetch: auth.preview, admin: { listUsers: auth.listUsers } },
  signOutOfPlana: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useLocation: () => auth.location,
}));

it("keeps the workspace unmounted during staff lookup and account preview", async () => {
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
  expect(screen.getByText("Preview account for 10 minutes").query()).toBeNull();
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
  auth.role = "superadmin";
  auth.preview.mockResolvedValue({
    data: { email: "anna@example.com", organizationId: "company-id", companyRole: "owner" },
  });
  await screen.rerender(
    <PlanaSignInGate>
      <Workspace />
    </PlanaSignInGate>,
  );
  await screen.getByRole("textbox").fill("anna@example.com");
  await screen.getByRole("button", { name: "Search" }).click();
  await screen.getByRole("button", { name: "Preview account for 10 minutes" }).click();
  await expect.element(screen.getByText("company-id")).toBeVisible();
  expect(auth.preview).toHaveBeenCalledWith("/plana/preview-account", {
    method: "POST",
    body: { userId: "customer" },
  });
  await screen.getByRole("button", { name: "End preview" }).click();
  await expect.element(screen.getByText("staff@example.com")).toBeVisible();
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
