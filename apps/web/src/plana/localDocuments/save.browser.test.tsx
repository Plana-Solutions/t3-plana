import { it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { planaCatalog } from "../projectSidebarState";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { SidebarProvider, SidebarMenu } from "~/components/ui/sidebar";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { ToastProvider, AnchoredToastProvider } from "~/components/ui/toast";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";
import { DocumentSidebar, LocalDocumentsButton } from "./LocalDocumentsButton";
import { documents, type DocumentProject } from "./files";
import { exportBody, htmlSource } from "./NativePreview";
import { DocumentsPage } from "./Workspace";
import { useLocation } from "@tanstack/react-router";
import "~/index.css";
const mocks = vi.hoisted(() => ({
  userId: "test",
  native: false,
  offline: false,
  saveAnswer: vi.fn(async () => true),
}));
vi.mock("~/state/entities", async (original) => ({
  ...(await original<typeof import("~/state/entities")>()),
  readThreadShell: ({ threadId }: { threadId: string }) => ({
    issues: [
      {
        tracker: "executor",
        host: "executor",
        scope: mocks.native ? "second/general" : "app/general",
        key: threadId === "original" ? "7" : "8",
      },
    ],
  }),
}));
vi.mock("~/auth/planaAuthClient", async (original) => ({
  ...(await original<typeof import("~/auth/planaAuthClient")>()),
  usePlanaAuth: () => ({ orgId: "org", userId: mocks.userId }),
  authClient: { useActiveOrganization: () => ({ data: { id: "org", name: "Team" } }) },
}));
vi.mock("../projectSidebarState", async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const id = "arbetsdokument-local";
  const apps = [
    {
      id: "second",
      pages: [{ pageTool: "second.show_case" }, { pageTool: "second.show_property" }],
    },
    {
      id,
      projectTool: id + ".artifacts.library",
      pages: [
        { pageTool: id + ".artifacts.library", sidebar: true },
        { pageTool: id + ".artifacts.open", readOnly: true },
      ],
    },
  ];
  return {
    ...(await original<typeof import("../projectSidebarState")>()),
    saveAnswer: mocks.saveAnswer,
    planaCatalog: Atom.make(() =>
      mocks.offline
        ? null
        : {
            environmentId: "env",
            app: { id: "app" },
            shown: mocks.native ? apps : [],
            pages: { apps: mocks.native ? apps : [] },
          },
    ),
    appTool: (_environment: string, _page: string, name: string) => {
      if (!/\.(list|get)$/.test(name)) throw Error("unexpected Executor tool");
      return Atom.make(AsyncResult.initial());
    },
  };
});
function DocumentsOutlet({ environmentId }: { environmentId: EnvironmentId }) {
  const location = useLocation();
  const { project } = location.search as { project?: DocumentProject };
  return location.pathname === "/env/pages/local/documents" ? (
    <DocumentsPage environmentId={environmentId} project={project} />
  ) : null;
}
it.each([false, true])(
  "saves once and opens the library as a page using the configured store (native = %s)",
  async (native) => {
    await page.viewport(1280, 800);
    mocks.native = native;
    mocks.offline = false;
    appAtomRegistry.refresh(planaCatalog);
    mocks.saveAnswer.mockClear();
    const environmentId = EnvironmentId.make("env");
    mocks.userId = randomUUID();
    const scope = JSON.stringify(["org", mocks.userId, environmentId, "app"]);
    const source = {
      kind: "answer" as const,
      sourceThreadId: ThreadId.make("original"),
      text: "## Entréstudie\n\n- [ ] Mät befintlig öppning",
      thread: { environmentId, threadId: ThreadId.make("chat") },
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
                    {!native && (
                      <DocumentSidebar
                        environmentId={environmentId}
                        project={{ desk: "general", key: "7", title: "Gustavsberg" }}
                      />
                    )}
                  </SidebarMenu>
                </div>
                <main>
                  <LocalDocumentsButton source={source} />
                </main>
                <DocumentsOutlet environmentId={environmentId} />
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
        expect.objectContaining({
          name: "Entréstudie",
          text: source.text,
          project: { app: "second", desk: "general", key: "7" },
          visualizations: [],
        }),
      );
      expect(await documents(scope).library()).toEqual([]);
      return;
    }
    expect(mocks.saveAnswer).not.toHaveBeenCalled();
    expect(screen.getByText("Entréstudie").query()).toBeNull();
    const [item] = await documents(scope).library();
    const first = await documents(scope).getDocument(item!.id, 1);
    expect(first.parts[0]?.body).toBe(source.text);
    const chart = { type: "html" as const, title: "Chart", body: '<input type="number">' };
    const exported = exportBody({ ...chart, controls: '["1"]' });
    await documents(scope).saveDocument({
      ...first,
      parts: [...first.parts, { ...chart, body: exported, controls: '["42"]' }],
    });
    expect(item!.links).toEqual(["c:general:7"]);
    await documents(scope).saveDocument({
      name: "Other desk",
      links: ["c:other:7"],
      archived: false,
      parts: [],
      version: 0,
    });
    await screen.getByRole("link", { name: "Arbetsdokument" }).click();
    const filter = page.getByRole("combobox");
    await expect.element(filter).toHaveTextContent("Gustavsberg");
    await expect.element(page.getByText("Entréstudie", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Other desk")).not.toBeInTheDocument();
    await page.getByRole("textbox").fill("Other desk");
    await page.getByRole("button", { name: "Alla projekt (1)" }).click();
    await expect.element(page.getByText("Other desk")).toBeVisible();
    await page.getByRole("textbox").fill("");
    await page.getByRole("button", { name: /Entréstudie/ }).click();
    await expect.element(page.getByRole("heading", { name: "Entréstudie" }).first()).toBeVisible();
    await page.getByRole("checkbox").click();
    await button("Spara ändringar").click();
    await expect.element(button("v3")).toBeVisible();
    const saved = await documents(scope).getDocument(item!.id, 3);
    expect(saved.parts[0]?.body).toBe(source.text.replace("[ ]", "[x]"));
    expect(htmlSource(exportBody(saved.parts[1]!), "[]")).toBe(
      exportBody({ ...chart, controls: '["42"]' }),
    );
    await page.getByRole("button", { name: "Redigera" }).click();
    await page.getByLabelText("Namn").fill("Osparat namn");
    mocks.offline = true;
    appAtomRegistry.refresh(planaCatalog);
    await expect
      .element(screen.getByRole("link", { name: "Arbetsdokument" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByLabelText("Namn")).toHaveValue("Osparat namn");
    mocks.offline = false;
    appAtomRegistry.refresh(planaCatalog);
  },
);
