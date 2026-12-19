import { it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { planaCatalog } from "../projectSidebarState";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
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
  native: false,
  saveAnswer: vi.fn(async () => true),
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
  const id = "arbetsdokument-local";
  const apps = [
    {
      id,
      pages: [
        { pageTool: id + ".artifacts.library", sidebar: true },
        { pageTool: id + ".artifacts.open", readOnly: true },
      ],
    },
  ];
  return {
    ...(await original<typeof import("../projectSidebarState")>()),
    saveAnswer: mocks.saveAnswer,
    planaCatalog: Atom.make(() => ({
      environmentId: "env",
      app: { id: "app" },
      shown: mocks.native ? apps : [],
      pages: { apps: mocks.native ? apps : [] },
    })),
    appTool: mocks.command,
  };
});
it.each([false, true])(
  "saves once without a dialog using the configured store (native = %s)",
  async (native) => {
    mocks.native = native;
    appAtomRegistry.refresh(planaCatalog);
    mocks.saveAnswer.mockClear();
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
                    {!native && <DocumentSidebar environmentId={environmentId} />}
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
    await expect.element(button("Sparat")).toBeVisible();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    if (native) {
      expect(mocks.saveAnswer).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        environmentId,
        expect.objectContaining({ id: "arbetsdokument-local" }),
        expect.objectContaining({ name: "Entréstudie", text: source.text, visualizations: [] }),
      );
      expect(await documents(scope).library()).toEqual([]);
      return;
    }
    expect(mocks.saveAnswer).not.toHaveBeenCalled();
    expect(screen.getByText("Entréstudie").query()).toBeNull();
    const [item] = await documents(scope).library();
    expect((await documents(scope).getDocument(item!.id, 1)).parts[0]?.body).toBe(source.text);
    await button("Arbetsdokument").click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /Entréstudie/ })
      .click();
    await expect.element(page.getByRole("heading", { name: "Entréstudie" }).first()).toBeVisible();
    expect(mocks.command).not.toHaveBeenCalled();
  },
);
