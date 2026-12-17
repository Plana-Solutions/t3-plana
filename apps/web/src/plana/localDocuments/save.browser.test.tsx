import { it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { SidebarProvider, SidebarMenu } from "~/components/ui/sidebar";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { ToastProvider, AnchoredToastProvider } from "~/components/ui/toast";
import { EnvironmentId } from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";
import { DocumentSidebar, LocalDocumentsButton } from "./LocalDocumentsButton";
import { documents } from "./files";
import "~/index.css";
const mocks = vi.hoisted(() => ({
  userId: "test",
  command: vi.fn(() => {
    throw Error("unexpected Executor tool");
  }),
}));
vi.mock("~/auth/planaAuthClient", async (original) => ({
  ...(await original<typeof import("~/auth/planaAuthClient")>()),
  usePlanaAuth: () => ({ orgId: "org", userId: mocks.userId }),
  authClient: { useActiveOrganization: () => ({ data: { id: "org", name: "Team" } }) },
}));
vi.mock("../projectSidebarState", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("../projectSidebarState")>()),
    planaCatalog: Atom.make({ environmentId: "env", app: { id: "app" } }),
    appTool: mocks.command,
  };
});
it("saves directly into the sidebar with no dialog or Executor invocation", async () => {
  const environmentId = EnvironmentId.make("env");
  mocks.userId = randomUUID();
  const scope = JSON.stringify(["org", mocks.userId, environmentId, "app"]);
  const source = {
    kind: "answer" as const,
    text: "## Entréstudie\n\n- [ ] Mät befintlig öppning",
    thread: null,
    run: null,
    messageId: "msg",
    environmentId,
  };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <ToastProvider>
          <AnchoredToastProvider>
            <SharedTooltipProvider>
              <div style={{ width: 270 }}>
                <SidebarMenu>
                  <DocumentSidebar environmentId={environmentId} />
                </SidebarMenu>
              </div>
              <main>
                <LocalDocumentsButton source={source} />
              </main>
            </SharedTooltipProvider>
          </AnchoredToastProvider>
        </ToastProvider>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { locale: "sv" },
  );
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await button("Spara").click();
  await expect.element(button("Entréstudie")).toBeVisible();
  expect(document.querySelector("[role=dialog]")).toBeNull();
  const [item] = await documents(scope).library();
  expect((await documents(scope).getDocument(item!.id, 1)).parts[0]?.body).toBe(source.text);
  await button("Entréstudie").click();
  await expect.element(page.getByRole("heading", { name: "Entréstudie" }).first()).toBeVisible();
  expect(mocks.command).not.toHaveBeenCalled();
});
