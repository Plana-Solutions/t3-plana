import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../test/render";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { ProjectPageFilePanel } from "./ProjectPageFilePanel";

vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: () => true,
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../hooks/useScratchProject", () => ({ useScratchProject: () => ({}) }));
vi.mock("./projectChat", async () => {
  const { Atom } = await import("effect/reactivity");
  return { planaNewChat: Atom.make(null), useProjectChatActions: () => ({}) };
});
vi.mock("./projectSidebarState", async () => {
  const { Atom } = await import("effect/reactivity");
  const modelContext = {
    desk: "general",
    caseKey: "1",
    key: "outputs/report.html",
    name: "report.html",
  };
  const environmentId = "test";
  const appId = "app";
  const view = Atom.make({ _tag: "root" });
  const catalog = Atom.make({
    environmentId,
    app: { id: "first" },
    shown: ["first", appId].map((id) => ({
      id,
      pages: [{ pageTool: id + ".show_case" }, { pageTool: id + ".show_property" }],
    })),
    livePages: { server: "executor" },
  });
  return {
    projectPageFile: Atom.make({ ...modelContext, environmentId, appId }),
    planaSidebarView: () => view,
    planaCatalogFor: () => catalog,
  };
});
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({
    _tag: "Success",
    value: {
      structuredContent: {
        modelContext: {
          desk: "general",
          caseKey: "1",
          key: "outputs/report.html",
          name: "report.html",
        },
        url: "https://preview.example/report",
      },
    },
  }),
}));
vi.mock("../components/files/readBoundedDocument", () => ({
  readBoundedDocument: async () =>
    new TextEncoder().encode("<!doctype html><h1>Project report</h1>"),
}));

it("restricts HTML from a second visible app and attaches it to the populated draft", async ({
  onTestFinished,
}) => {
  const draft = DraftId.make("project-draft");
  const store = useComposerDraftStore.getState();
  onTestFinished(() => store.clearComposerContent(draft));
  await using screen = await render(
    <ProjectPageFilePanel environmentId={EnvironmentId.make("test")} appId="app" draft={draft} />,
  );
  const add = screen.getByRole("button", { name: "Add to chat" });
  await expect.element(add).toBeVisible();
  const frame = document.querySelector("iframe")!;
  const html = decodeURIComponent(frame.src);
  expect(html).toMatch(
    /^data:text\/html;charset=utf-8,<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'/,
  );
  expect(html).toContain("<h1>Project report</h1>");
  expect(frame.sandbox.contains("allow-same-origin")).toBe(false);
  store.setPrompt(draft, "Summarize this");
  await act(() => (add.element() as HTMLButtonElement).click());
  expect(store.getComposerDraft(draft)).toMatchObject({
    prompt: expect.stringContaining("Summarize this"),
    environmentContexts: [expect.objectContaining({ label: "report.html" })],
  });
});
