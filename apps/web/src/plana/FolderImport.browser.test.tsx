import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { MunicipalIntake } from "./MunicipalIntake";
import { FolderImport } from "./FolderImport";

it("keeps relative paths across folder picker, mixed drops and multiple directory batches", async () => {
  await using _screen = await render(
    <FolderImport
      environmentId={EnvironmentId.make("local")}
      app="example"
      destination={{
        folder: "Projects/demo",
        title: "Test upload",
        close: vi.fn(),
        allowFolders: true,
        maxFiles: 3,
      }}
    />,
  );
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  const picker = document.querySelector<HTMLInputElement>("input[webkitdirectory]")!;
  const selected = new DataTransfer();
  const drawing = new File(["1"], "Plan.pdf");
  Object.defineProperty(drawing, "webkitRelativePath", { value: "A/Plan.pdf" });
  selected.items.add(drawing);
  picker.files = selected.files;
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  await dialog.getByRole("button", { name: /^A\s*1$/ }).click();
  await expect.element(dialog.getByRole("button", { name: "Remove A/Plan.pdf" })).toBeVisible();
  const transfer = new DataTransfer();
  const folder = transfer.items.add(new File([], "B"))!;
  const entry = (name: string) => ({
    name,
    isFile: true,
    file: (resolve: (file: File) => void) => resolve(new File(["2"], name)),
  });
  const directory = (name: string, children: unknown[]) => ({
    name,
    isDirectory: true,
    createReader: () => ({
      readEntries: (resolve: (batch: unknown[]) => void) => resolve(children.splice(0, 1)),
    }),
  });
  Object.defineProperty(folder, "webkitGetAsEntry", {
    value: () => directory("B", [entry("Plan.pdf"), directory("C", [entry("Plan.pdf")])]),
  });
  const loose = transfer.items.add(new File(["3"], "Ansökan.pdf"));
  Object.defineProperty(transfer, "items", { value: [folder, loose] });
  dialog
    .element()
    .dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  const folderButton = dialog.getByRole("button", { name: /^B\s*2$/ });
  await expect.element(folderButton).toHaveAttribute("aria-expanded", "false");
  await folderButton.click();
  await dialog.getByRole("button", { name: /^C\s*1$/ }).click();
  for (const path of ["B/Plan.pdf", "B/C/Plan.pdf", "Ansökan.pdf"])
    await expect
      .element(dialog.getByRole("button", { name: "Remove " + path, exact: true }))
      .toBeVisible();
  const upload = dialog.getByRole("button", { name: "Upload" });
  await expect.element(upload).toBeDisabled();
  expect(dialog.element().textContent).not.toContain("Projects/demo");
  await dialog.getByRole("button", { name: "Remove B/Plan.pdf" }).click();
  await expect.element(upload).toBeEnabled();
  await dialog.getByRole("button", { name: "Remove B/", exact: true }).click();
  await expect
    .element(dialog.getByRole("button", { name: "Remove B/C/Plan.pdf" }))
    .not.toBeInTheDocument();
  await expect.element(dialog.getByRole("button", { name: "Remove A/Plan.pdf" })).toBeVisible();
  await dialog.getByRole("button", { name: "Clear selection" }).click();
  await expect.element(upload).not.toBeInTheDocument();
});

vi.mock("../auth/planaAuthConfig", () => ({ isPlanaAuthConfigured: () => true }));
vi.mock("../auth/planaAuthClient", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "example", name: "Example" } }) },
  getPlanaToken: async () => "test",
}));
vi.mock("./policyApiUrl", () => ({ resolvePolicyApiUrl: () => "https://policy.example" }));
vi.mock("../mcpAppPages/state", () => ({ mcpAppPages: { applyPagesChanged: vi.fn() } }));

const command = vi.hoisted(() => vi.fn());
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => command }));
vi.mock("../state/mcpApps", () => ({ mcpAppEnvironment: { callTool: {} } }));

it("cancels a municipal draft without uploading or creating anything", async () => {
  const original = globalThis.fetch;
  const put = vi.fn(async () => new Response(null, { status: 201 }));
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((url, options) =>
      String(url).startsWith("https://policy.example/") ? put() : original(url, options),
    );
  const close = vi.fn();
  command.mockClear();
  try {
    await using _screen = await render(
      <MunicipalIntake
        environmentId={EnvironmentId.make("local")}
        app="example"
        pageTool="example.overview"
        folder="Projects/demo"
        close={close}
      />,
      { locale: "sv" },
    );
    const dialog = page.getByRole("dialog", { name: "Nytt ärende" });
    await expect.element(dialog).toBeVisible();
    const batch = new DataTransfer();
    batch.items.add(new File(["test"], "Plan.pdf"));
    dialog
      .element()
      .dispatchEvent(
        new DragEvent("drop", { dataTransfer: batch, bubbles: true, cancelable: true }),
      );
    await expect.element(dialog.getByRole("button", { name: "Ta bort Plan.pdf" })).toBeVisible();
    await dialog.getByRole("button", { name: "Avbryt" }).click();
    expect(close).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("uses the hosted gateway for municipal lookup and creation and keeps completed uploads across a failed save", async () => {
  const original = globalThis.fetch;
  const put = vi
    .fn(async (_url: string) => new Response(null, { status: 201 }))
    .mockRejectedValueOnce(new Error("Lost upload response"));
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((url, options) =>
      String(url).startsWith("https://policy.example/") ? put(String(url)) : original(url, options),
    );
  const close = vi.fn();
  const saved = vi.fn();
  const onCreated = vi.fn();
  command.mockImplementation(async ({ input }) => {
    const success = (structuredContent: unknown) => ({
      _tag: "Success",
      value: { structuredContent },
    });
    if (input.name === "municipal-dev.properties.suggest")
      return success({ items: [{ id: "1", label: "Storgatan 4" }] });
    if (input.name === "municipal-dev.properties.resolve")
      return success({ address: "Storgatan 4", property: "TELLUS 5" });
    if (input.name !== "municipal-dev.cases.create") throw Error("unexpected tool");
    saved(input.arguments);
    return saved.mock.calls.length === 1 ? { _tag: "Failure" } : success({ key: "demo" });
  });
  try {
    await using _screen = await render(
      <MunicipalIntake
        environmentId={EnvironmentId.make("local")}
        app="municipal-dev"
        pageTool="municipal-dev.overview"
        folder="Projects/demo"
        close={close}
        onCreated={onCreated}
      />,
    );
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", { name: "Create case" });
    await expect.element(submit).toBeDisabled();
    const transfer = new DataTransfer();
    transfer.items.add(new File(["test"], "Plan.pdf"));
    dialog
      .element()
      .dispatchEvent(
        new DragEvent("drop", { dataTransfer: transfer, cancelable: true, bubbles: true }),
      );
    await expect.element(dialog.getByRole("button", { name: "Remove Plan.pdf" })).toBeVisible();
    await dialog.getByLabelText("Address").fill("Storgatan");
    await page.getByRole("option", { name: "Storgatan 4" }).click();
    await expect.element(dialog.getByLabelText("Property designation")).toHaveValue("TELLUS 5");
    expect(put).not.toHaveBeenCalled();
    await submit.click();
    await expect.element(dialog.getByRole("alert")).toBeVisible();
    expect(saved).not.toHaveBeenCalled();
    await submit.click();
    await expect.element(dialog.getByRole("alert")).toBeVisible();
    expect(close).not.toHaveBeenCalled();
    await submit.click();
    await expect.poll(() => close.mock.calls.length).toBe(1);
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0]).toEqual(put.mock.calls[1]);
    expect(new URL(put.mock.calls[0]![0]).searchParams.get("uploadId")).toBeTruthy();
    expect(saved).toHaveBeenCalledTimes(2);
    expect(onCreated).toHaveBeenCalledExactlyOnceWith({ key: "demo" });
    expect(saved.mock.calls[0]).toEqual(saved.mock.calls[1]);
    expect(saved).toHaveBeenLastCalledWith({
      draftId: "demo",
      selection: { kind: "address", id: "1", query: "storgatan" },
      files: [{ sandboxPath: "files/Projects/demo/Plan.pdf", size: 4 }],
    });
  } finally {
    spy.mockRestore();
  }
});

it("does not submit a case again while approval is pending", async () => {
  command.mockImplementation(async ({ input }) => {
    if (input.readOnlyName === "example.properties.suggest")
      return {
        _tag: "Success",
        value: { structuredContent: { items: [{ id: "1", label: "Storgatan 4" }] } },
      };
    if (input.readOnlyName === "example.properties.resolve")
      return {
        _tag: "Success",
        value: { structuredContent: { address: "Storgatan 4", property: "TELLUS 5" } },
      };
    return {
      _tag: "Success",
      value: { isError: true, content: [{ type: "text", text: "approval-required" }] },
    };
  });
  const close = vi.fn();
  await using _screen = await render(
    <MunicipalIntake
      environmentId={EnvironmentId.make("local")}
      app="example"
      pageTool="example.overview"
      folder="Projects/demo"
      close={close}
    />,
  );
  const dialog = page.getByRole("dialog");
  await dialog.getByLabelText("Address").fill("Storgatan");
  await page.getByRole("option", { name: "Storgatan 4" }).click();
  const submit = dialog.getByRole("button", { name: "Create case" });
  await submit.click();
  await expect.element(dialog.getByText("Waiting for approval")).toBeVisible();
  await expect.element(submit).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => close.mock.calls.length).toBe(1);
});

it("returns only new organization files to the calling page after confirmation", async () => {
  const onAdded = vi.fn();
  const closed = Promise.withResolvers<void>();
  const urls: string[] = [];
  const original = globalThis.fetch;
  const put = vi.fn(
    async (_options?: RequestInit) => new Response(null, { status: urls.length === 1 ? 201 : 409 }),
  );
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    if (!String(url).startsWith("https://policy.example/")) return original(url, options);
    urls.push(String(url));
    return put(options);
  });
  try {
    await using _screen = await render(
      <FolderImport
        environmentId={EnvironmentId.make("local")}
        app="example"
        destination={{
          folder: "Projects/demo",
          title: "Test upload",
          close: () => closed.resolve(),
          onAdded,
        }}
      />,
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const transfer = new DataTransfer();
    const file = new File(["drawing"], "Plan 1.pdf");
    transfer.items.add(file);
    picker.files = transfer.files;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(dialog.getByRole("button", { name: "Remove Plan 1.pdf" })).toBeVisible();
    const drop = (target: Element, file: File) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      for (const type of ["dragenter", "dragover", "drop"]) {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
        target.dispatchEvent(event);
        if (type !== "dragenter") expect(event.defaultPrevented).toBe(true);
      }
    };
    const other = new File(["other"], "Existing.pdf");
    drop(picker.parentElement!, other);
    await expect.element(dialog.getByRole("button", { name: "Remove Existing.pdf" })).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Remove Plan 1.pdf" })).toBeVisible();
    drop(picker.parentElement!.querySelector("button")!, other);
    drop(dialog.element(), other);
    expect(put).not.toHaveBeenCalled();
    (
      dialog.getByRole("button", { name: /^(Upload|Ladda upp)$/ }).element() as HTMLButtonElement
    ).focus();
    await userEvent.keyboard("{Enter}");
    await closed.promise;
    expect(put).toHaveBeenCalledTimes(2);
    expect(urls[0]).toBe(
      "https://policy.example/v1/orgs/example/files?path=Projects%2Fdemo%2FPlan+1.pdf",
    );
    expect(put.mock.calls[0]?.[0]).toMatchObject({
      method: "PUT",
      headers: { authorization: "Bearer test" },
      body: file,
    });
    expect(onAdded).toHaveBeenCalledExactlyOnceWith("Projects/demo/Plan 1.pdf", 7);
  } finally {
    spy.mockRestore();
  }
});
