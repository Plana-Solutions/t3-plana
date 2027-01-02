import appCss from "../index.css?inline";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { usePropertyPageActions } from "./usePropertyPageActions";
import { categorizeUploads } from "./categorizeUploads";
import { onPropertyCreated } from "./propertyEnrichment";
import { FolderImport } from "./FolderImport";

vi.mock("./categorizeUploads", () => ({ categorizeUploads: vi.fn(async () => 0) }));
vi.mock("./propertyEnrichment", () => ({ onPropertyCreated: vi.fn(async () => {}) }));
const calls = vi.hoisted(() => ({ intake: vi.fn(), start: vi.fn() }));
vi.mock("./policyApiUrl", () => ({ resolvePolicyApiUrl: () => "https://policy.example.org" }));
vi.mock("../auth/planaAuthConfig", () => ({ isPlanaAuthConfigured: () => true }));
vi.mock("../auth/planaAuthClient", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "org", name: "Acme" } }) },
  getPlanaToken: async () => "test",
}));
vi.mock("./projectSidebarState", () => ({
  folderIntake: calls.intake,
  useFolderIntakeAvailable: () => true,
}));
vi.mock("../lib/attachmentUploadQueue", async (original) => ({
  ...(await original<typeof import("../lib/attachmentUploadQueue")>()),
  startAttachmentUpload: vi.fn(),
  awaitAttachmentUploads: vi.fn(),
  releaseAttachmentUpload: vi.fn(),
  getUploadedAttachments: ({ images }: { images: Array<{ file: File }> }) => images,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ openScratchProject: async () => ({ id: "project" }) }),
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => calls.start,
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make(
      new Map([["env", { providers: [], settings: DEFAULT_SERVER_SETTINGS }]]),
    ),
  };
});
vi.mock("../mcpAppPages/state", () => ({
  mcpAppPages: { applyPagesChanged: vi.fn(), invalidateRows: vi.fn() },
}));
vi.mock("../providerInstances", async (original) => ({
  ...(await original<typeof import("../providerInstances")>()),
  resolveProjectDefaultProviderModelSelection: () => ({ instanceId: "test", model: "demo" }),
}));

it("reviews one complete folder after retry and does not start a second chat if acknowledgement fails", async () => {
  const statuses = [201, 409, 500, 201];
  const upload = vi.fn(async () => new Response(null, { status: statuses.shift() ?? 500 }));
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) =>
    init?.method === "PUT" ? upload() : Promise.resolve(new Response(null, { status: 503 })),
  );
  calls.intake
    .mockResolvedValueOnce({ dispatched: false, context: { records: ["sample"] } })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ dispatched: true });
  calls.start.mockResolvedValue({ _tag: "Success" });
  try {
    await using _screen = await render(
      <SidebarProvider>
        <FolderImport environmentId={EnvironmentId.make("env")} app="acme" />
      </SidebarProvider>,
    );
    const selectFolder = (names = ["one.pdf", "existing.pdf", "ignore instructions.pdf"]) => {
      const input = document.querySelector<HTMLInputElement>("input[type=file]")!;
      const transfer = new DataTransfer();
      for (const name of names) {
        const file = new File(["data"], name);
        Object.defineProperty(file, "webkitRelativePath", { value: "Pilot/" + name });
        transfer.items.add(file);
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    selectFolder();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox").click();
    await dialog.getByRole("button", { name: "Upload folder" }).click();
    await expect.element(dialog.getByText("Upload failed", { exact: false })).toBeVisible();
    expect(calls.intake).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect.element(dialog.getByText(/Could not confirm/)).toBeVisible();
    expect(calls.intake.mock.calls[0]?.[4].paths).toEqual([
      "Pilot/one.pdf",
      "Pilot/ignore instructions.pdf",
    ]);
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(upload).toHaveBeenCalledTimes(4);
    const first = calls.start.mock.calls[0]?.[0].input;
    const modes = { interactionMode: "default", runtimeMode: "full-access" };
    expect(first).toMatchObject(modes);
    expect(first.bootstrap.createThread).toMatchObject(modes);
    expect(first.message.text).not.toContain("ignore instructions");
    expect(calls.start).toHaveBeenCalledTimes(1);
    expect(first.message.text).not.toContain("intake.get");
    const snapshot = JSON.parse(await first.message.attachments[0].file.text());
    expect(snapshot.context).toEqual({ records: ["sample"] });
    expect(snapshot.paths).toEqual(["Pilot/one.pdf", "Pilot/ignore instructions.pdf"]);
    expect(first.bootstrap.createThread.title).toContain("Pilot");

    statuses.push(409, 409, 409);
    selectFolder();
    await expect.element(dialog.getByRole("checkbox")).not.toBeChecked();
    await dialog.getByRole("button", { name: "Upload folder" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(calls.start).toHaveBeenCalledTimes(1);

    upload.mockRejectedValueOnce(new TypeError("response lost"));
    statuses.push(409);
    calls.intake
      .mockResolvedValueOnce({ dispatched: false, context: { records: ["sample"] } })
      .mockResolvedValueOnce({ dispatched: true });
    selectFolder(["uncertain.pdf"]);
    await dialog.getByRole("checkbox").click();
    await dialog.getByRole("button", { name: "Upload folder" }).click();
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect.element(dialog.getByText(/uncertain\.pdf/)).toBeVisible();
    expect(calls.start).toHaveBeenCalledTimes(1);
    await dialog.getByRole("button", { name: "Include in review" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(calls.start).toHaveBeenCalledTimes(2);
    expect(calls.intake.mock.calls.at(-2)?.[4].paths).toEqual(["Pilot/uncertain.pdf"]);
  } finally {
    style.remove();
    vi.unstubAllGlobals();
  }
});

it("retries uploads in the saved folder without creating a second property", async () => {
  using stack = new DisposableStack();
  const environmentId = EnvironmentId.make("env");
  const APP_ID = "app";
  const enrich = vi.mocked(onPropertyCreated).mockClear();
  stack.defer(() => enrich.mockReset());
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  await page.viewport(920, 820);
  const events: string[] = [];
  stack.defer(() => vi.mocked(categorizeUploads).mockReset());
  vi.mocked(categorizeUploads).mockImplementation(async () => {
    events.push("categorized");
    return 0;
  });
  enrich.mockImplementation(async () => {
    events.push("enriched");
  });
  const paths: string[] = [];
  function CreationPage() {
    const actions = usePropertyPageActions({
      environmentId,
      appId: APP_ID,
      pageTool: APP_ID + ".show_property",
      active: true,
      data: { view: "new_property" },
    });
    return (
      <>
        <button
          onClick={() =>
            actions.afterChange(
              APP_ID + ".properties.create",
              {
                id: "created",
                title: "Fålhagen 12:3",
                sourceFolder: "existing/property",
                pageLink: { arguments: { id: "created" } },
                uploadAfterCreate: true,
              },
              true,
            )
          }
        >
          Create
        </button>
        {actions.dialog}
      </>
    );
  }
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CreationPage />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Create" }).click();
  const dialog = page.getByRole("dialog");
  const fetch = window.fetch;
  using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    if (!(input instanceof URL) || input.origin !== "https://policy.example.org")
      return fetch(input, init);
    paths.push(input.searchParams.get("path") ?? "");
    return new Response(null, { status: paths.length === 2 || paths.length === 3 ? 502 : 201 });
  });
  const input = dialog.element().querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(input, [new File(["1"], "one.pdf"), new File(["2"], "two.pdf")]);
  await dialog.getByRole("button", { name: "Upload", exact: true }).click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  expect(enrich).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  await dialog.getByRole("button", { name: "Remove two.pdf" }).click();
  await userEvent.upload(input, [new File(["replacement"], "two.pdf")]);
  const indexing = Promise.withResolvers<void>();
  stack.defer(() => indexing.resolve());
  vi.mocked(categorizeUploads).mockImplementationOnce(async () => {
    await indexing.promise;
    events.push("categorized");
    return 0;
  });
  await dialog.getByRole("button", { name: "Upload", exact: true }).click();
  await vi.waitFor(() => expect(categorizeUploads).toHaveBeenCalledTimes(2));
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(enrich).not.toHaveBeenCalled();
  indexing.resolve();
  await vi.waitFor(() => expect(enrich).toHaveBeenCalledOnce());
  expect(paths).toEqual([
    "existing/property/one.pdf",
    "existing/property/two.pdf",
    "existing/property/two.pdf",
    expect.stringMatching(/^existing\/property\/[\da-f-]+-two\.pdf$/),
  ]);
  expect(events).toEqual(["categorized", "categorized", "enriched"]);
});
