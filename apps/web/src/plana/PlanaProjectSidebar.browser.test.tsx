import appCss from "../index.css?inline";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type McpAppPagesApp,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { SidebarProvider } from "../components/ui/sidebar";
import { DraftId } from "../composerDraftStore";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useRightPanelStore } from "../rightPanelStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShells, useServerConfigs } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { makeThreadFixture } from "../test-fixtures";
import { resolvePolicyApiUrl } from "./policyApiUrl";
import { usePropertyPageActions } from "./usePropertyPageActions";
import { onPropertyCreated } from "./propertyEnrichment";
import { categorizeUploads } from "./categorizeUploads";
import { PlanaProjectSidebar, ProjectTrash, usePlanaChat } from "./PlanaProjectSidebar";
import {
  findProjectApp,
  findPropertyApp,
  sidebarAppEntries,
  openProjectView,
  ROOT_VIEW,
  type ProjectCase,
} from "./projectSidebar.logic";
import {
  appTool,
  caseResultForPage,
  showMoreItems,
  changeProject,
  saveProperty,
  createProperty,
  caseLinks,
  planaSidebarView,
  type planaCatalog,
  type PendingCaseLink,
} from "./projectSidebarState";

type PlanaCatalogValue = Atom.Type<typeof planaCatalog>;

const hoisted = vi.hoisted(() => ({
  linkCase: vi.fn(),
  newChatShell: null as null | Atom.Writable<{
    readonly issues?: ReadonlyArray<ThreadIssueLink>;
  } | null>,
  catalog: null as null | Atom.Writable<PlanaCatalogValue>,
}));

vi.mock("../state/entities", { spy: true });
vi.mock("../state/query", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ openScratchProject: async () => null }),
}));
vi.mock(import("../mcpAppPages/state"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const idle = Atom.make(null);
  return {
    mcpAppPages: { ...actual.mcpAppPages, pagesChangedListener: () => idle },
  };
});
vi.mock(import("./projectSidebarState"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const shell = Atom.make<{ readonly issues?: ReadonlyArray<ThreadIssueLink> } | null>(null).pipe(
    Atom.keepAlive,
  );
  const catalog = Atom.make<PlanaCatalogValue>(null).pipe(Atom.keepAlive);
  hoisted.newChatShell = shell;
  hoisted.catalog = catalog;
  hoisted.linkCase.mockResolvedValue({ _tag: "Success" });
  return {
    ...actual,
    appTool: vi.fn(),
    showMoreItems: vi.fn(),
    changeProject: vi.fn(),
    saveProperty: vi.fn(),
    createProperty: vi.fn(),
    planaCatalog: catalog,
    planaCatalogFor: () => catalog,
    caseLinks: actual.createCaseLinkAtoms({
      threadShellAtom: () => shell,
      linkCase: hoisted.linkCase,
    }),
  };
});

const environmentId = EnvironmentId.make("env-spike");
const hiddenProjectId = ProjectId.make("plana-hidden-t3-project");
vi.mock("../auth/planaAuthConfig", { spy: true });
vi.mock("../auth/planaAuthClient", () => ({
  usePlanaAuth: () => ({ userId: null }),
  authClient: { useActiveOrganization: () => ({ data: { id: "org", name: "Team" } }) },
  getPlanaToken: async () => "test",
}));
vi.mock("./policyApiUrl", { spy: true });
vi.mock("./propertyEnrichment", { spy: true });
vi.mock("./categorizeUploads", () => ({ categorizeUploads: vi.fn() }));
vi.mock("./pageConfirmation", () => ({ isManagedExecutor: () => true }));
vi.mock("../hooks/useThreadRouteTarget", () => ({ useThreadRouteTarget: vi.fn(() => null) }));

const APP_ID = "zz-property-spike";

const apps: ReadonlyArray<McpAppPagesApp> = [
  {
    id: APP_ID,
    pages: [
      {
        pageTool: `${APP_ID}.overview`,
        title: "Fastighetsöversikt",
        resourceUri: "ui://overview",
        sidebar: true,
      },
      {
        pageTool: `${APP_ID}.show_case`,
        title: "Ärende",
        resourceUri: "ui://case",
        sidebar: false,
      },
      {
        pageTool: `${APP_ID}.show_property`,
        title: "Fastighet",
        resourceUri: "ui://property",
        sidebar: false,
      },
    ],
    rows: [],
  },
  {
    id: "zz-addon-spike",
    projectTool: "zz-addon-spike.checklist",
    pages: [
      {
        pageTool: "zz-addon-spike.checklist",
        title: "Bygglovschecklista",
        resourceUri: "ui://checklist",
        sidebar: true,
      },
    ],
    rows: [
      {
        id: "new-checklist",
        title: "Ny checklista",
        collection: "Checklistor",
        action: "create",
        pageTool: "zz-addon-spike.checklist",
        arguments: { mode: "create" },
      },
      {
        collection: "Checklistor",
        id: "row-viby",
        title: "Viby etapp 2",
        subtitle: "3 kvar",
        pageTool: "zz-addon-spike.checklist",
        arguments: {},
      },
    ],
  },
];

const cases = [
  {
    key: "1",
    displayKey: "#1",
    sidebarSections: [
      { id: "schedule", label: "Tidsplan" },
      { id: "files", label: "Filer" },
    ],
    title: "#1 Gustavshem 6 – veterinärklinik",
    desk: "general",
    url: null,
    state: { name: "Öppen", category: "open" },
    supportsPropertyLinks: true,
    properties: [{ id: "prop-gustavshem-6", title: "Gustavshem 6" }],
  },
  {
    key: "3",
    displayKey: "#3",
    title: "#3 Viby – detaljplan etapp 2",
    desk: "general",
    url: null,
    state: { name: "Öppen", category: "open" },
    properties: [
      { id: "prop-viby-19-3", title: "Viby 19:3" },
      { id: "prop-viby-19-1", title: "Viby 19:1" },
    ],
  },
];

const closedCase = {
  key: "9",
  displayKey: "#9",
  title: "#9 Hagby – rivningslov",
  desk: "unbound",
  url: null,
  state: { name: "Avslutad", category: "closed" },
  supportsPropertyLinks: true,
  properties: [],
};

const properties = [
  { id: "prop-gustavshem-6", title: "Gustavshem 6", subtitle: "Stockholm", archived: false },
  { id: "prop-viby-19-3", title: "Viby 19:3", subtitle: "Örebro" },
  { id: "prop-viby-19-1", title: "Viby 19:1", subtitle: "Örebro" },
];

const toolData = (name: string, args: Record<string, unknown>): unknown => {
  switch (name) {
    case `${APP_ID}.cases.list`:
      return { items: args["state"] === "closed" ? [closedCase] : cases };
    case `${APP_ID}.cases.get`:
      if (args["key"] === cases[0]!.key) {
        return {
          ...cases[0],
          supportsCompactView: true,
          body: "Original",
          projectDetails: { revision: 3, lead: "", start: "", end: "" },
        };
      }
      return args["key"] === closedCase.key
        ? closedCase
        : (cases.find((item) => item.key === args["key"]) ?? null);
    case `${APP_ID}.properties.list`:
      return { items: properties.filter((p) => p.title.includes(String(args["query"] ?? ""))) };
    default:
      return null;
  }
};
const toolAtoms = new Map<string, Atom.Atom<AsyncResult.AsyncResult<unknown, never>>>();
const fakeAppTool = (
  _env: EnvironmentId,
  _pageTool: string,
  name: string,
  args: Record<string, unknown> = {},
) => {
  const key = JSON.stringify([name, args]);
  let atom = toolAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make(AsyncResult.success(toolData(name, args)));
    toolAtoms.set(key, atom);
  }
  return atom;
};

const case1Link = (): ThreadIssueLink => ({
  tracker: IssueTrackerKind.make("executor"),
  host: "executor",
  scope: `${APP_ID}/general`,
  key: "1",
  projectId: hiddenProjectId,
  url: "https://executor.example/cases/1",
  source: "manual",
  linkedAt: "2026-12-10T09:00:00.000Z",
  displayKey: "#1",
  title: cases[0]!.title,
});

function shell(
  id: string,
  title: string,
  updatedAt: string,
  issues: ReadonlyArray<ThreadIssueLink> = [],
): EnvironmentThreadShell {
  return {
    ...makeThreadFixture({
      environmentId,
      id: ThreadId.make(id),
      projectId: hiddenProjectId,
      title,
    }),
    updatedAt,
    issues,
  };
}

const shells = [
  shell("chat-loose", "Snabbfråga om taxering", "2026-12-10T12:00:00.000Z"),
  shell("chat-case1", "Geoteknik för Gustavshem 6", "2026-12-10T11:00:00.000Z", [case1Link()]),
];

const app = findPropertyApp(apps)!;
const target = {
  environmentId,
  app,
  sidebarApps: apps.map((entry) => sidebarAppEntries(entry, app)),
  apps,
  hidden: [],
  server: "executor",
  deskProjects: new Map([[`${APP_ID}/general`, scopeProjectRef(environmentId, hiddenProjectId)]]),
};

describe("PlanaProjectSidebar in Chromium", () => {
  async function renderProjectSidebar(stack: AsyncDisposableStack) {
    stack.defer(() => appAtomRegistry.set(planaSidebarView(environmentId, APP_ID), ROOT_VIEW));
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await page.viewport(320, 900);

    vi.mocked(appTool).mockImplementation(fakeAppTool);
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [environmentId, { environment: { capabilities: { issueLinkedThreads: true } } }],
      ]) as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useEnvironmentQuery).mockImplementation((atom) => ({
      data:
        atom === null
          ? null
          : {
              threads: [
                // Also a loaded shell: it must still list once.
                {
                  id: ThreadId.make("chat-case1"),
                  projectId: hiddenProjectId,
                  title: "Geoteknik för Gustavshem 6",
                  archivedAt: null,
                  settled: true,
                },
                {
                  id: ThreadId.make("chat-case1-remote"),
                  projectId: hiddenProjectId,
                  title: "Äldre chatt om bygglov",
                  archivedAt: null,
                  settled: true,
                },
              ],
            },
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: atom !== null,
      refresh: () => {},
    }));
    const newThreadId = ThreadId.make("chat-new");
    const startThread = vi
      .fn()
      .mockResolvedValue({ draftId: DraftId.make("draft-new"), threadId: newThreadId });
    vi.mocked(useNewThreadHandler).mockReturnValue(startThread);

    const onNavigate = vi.fn();
    const threadId = ThreadId.make("chat-loose");
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(environmentId, threadId),
    });
    stack.defer(() => {
      vi.mocked(useThreadRouteTarget).mockReset();
    });

    const screen = stack.use(
      await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <ConfirmDialogHost />
            <div className="w-72 bg-sidebar text-sidebar-foreground">
              <PlanaProjectSidebar target={target} onNavigate={onNavigate} />
            </div>
          </SidebarProvider>
        </AppAtomRegistryProvider>,
        { locale: "sv" },
      ),
    );
    const heading = (name: string) => screen.getByRole("heading", { name, exact: true });

    return { screen, heading, threadId, newThreadId, startThread };
  }

  it("creates a property from the collapsed section and manages loose chats", async () => {
    await using stack = new AsyncDisposableStack();
    const { screen, heading, threadId } = await renderProjectSidebar(stack);
    for (const name of ["Projekt", "Fastigheter", "Appar", "Chattar"]) {
      await expect.element(heading(name)).toBeVisible();
    }
    await expect.element(heading("Checklistor")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Ny checklista" }))
      .toHaveAttribute("href", expect.stringContaining("new-checklist"));
    const section = (name: string) => screen.getByRole("button", { name, exact: true });
    const propertiesToggle = section("Fastigheter");
    await propertiesToggle.click();
    await expect.element(propertiesToggle).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(screen.getByText(properties[0]!.title, { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText(cases[0]!.title)).toBeVisible();
    await section("Checklistor").click();
    await section("Appar").click();
    await expect.element(heading("Checklistor")).not.toBeInTheDocument();
    await expect.element(section("Hantera appar")).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await expect.element(section("Checklistor")).toHaveAttribute("aria-expanded", "false");
    await section("Checklistor").click();
    await expect.element(screen.getByRole("link", { name: "Ny checklista" })).toBeVisible();
    const create = vi
      .mocked(createProperty)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("new-property");
    await userEvent.click(screen.getByRole("button", { name: "Ny fastighet" }));
    const newProperty = page.getByRole("dialog");
    const save = newProperty.getByRole("button", { name: "Skapa", exact: true });
    await expect.element(save).toBeDisabled();
    await userEvent.fill(newProperty.getByRole("textbox"), "Gustavshem 6");
    await userEvent.click(save);
    await expect.element(newProperty.getByText("Kunde inte skapa fastigheten.")).toBeVisible();
    await userEvent.fill(newProperty.getByRole("textbox"), "  Ängen 2:1  ");
    await userEvent.click(save);
    await expect.element(newProperty).not.toBeInTheDocument();
    await expect.element(propertiesToggle).toHaveAttribute("aria-expanded", "false");
    await propertiesToggle.click();
    expect(create).toHaveBeenLastCalledWith(appAtomRegistry, environmentId, app, "Ängen 2:1");
    expect(changeProject).not.toHaveBeenCalled();
    await expect.element(screen.getByText(cases[0]!.title)).toBeVisible();
    await expect.element(screen.getByText(cases[1]!.title)).toBeVisible();
    await expect
      .element(
        screen.getByRole("button", { name: `${cases[1]!.title} 2 fastigheter`, exact: true }),
      )
      .toBeVisible();
    for (const property of properties) {
      await expect.element(screen.getByText(property.title, { exact: true })).toBeVisible();
    }
    await expect.element(screen.getByText("Bygglovschecklista", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Viby etapp 2 3 kvar" }))
      .toHaveAttribute("href", expect.stringContaining("row=row-viby"));
    await expect.element(section("Hantera appar")).not.toBeInTheDocument();
    expect(screen.getByText("Fastighetsöversikt").elements()).toHaveLength(0);
    await expect.element(screen.getByText("Snabbfråga om taxering")).toBeVisible();
    expect(screen.getByText("Geoteknik för Gustavshem 6").elements()).toHaveLength(0);
    expect(screen.getByText("plana-hidden-t3-project").elements()).toHaveLength(0);

    const menu = screen.getByRole("button", { name: "Trådåtgärder för Snabbfråga om taxering" });
    await menu.click();
    await page.getByRole("menuitem", { name: "Byt namn" }).click();
    const title = screen.getByRole("textbox", { name: "Trådtitel" });
    await expect.element(title).toHaveFocus();
    await title.fill("Changed");
    await userEvent.keyboard("{Escape}");
    await menu.click();
    await page.getByRole("menuitem", { name: "Ta bort" }).click();
    await expect.element(page.getByRole("alertdialog", { name: /om taxering/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    const looseChat = screen.getByRole("link", { name: "Snabbfråga om taxering" });
    await screen.router!.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
    await expect.element(looseChat).toHaveAttribute("data-active", "true");
    const propertyLink = screen.getByRole("link", { name: /Gustavshem 6\s?Stockholm/ });
    await propertyLink.click({ button: "right" });
    await expect.element(page.getByRole("menuitem", { name: "Lägg till i chatten" })).toBeEnabled();
    await userEvent.keyboard("{Escape}");
    await screen.router!.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("other"), threadId },
    });
    await expect.element(looseChat).toHaveAttribute("data-active", "false");
  });

  it("drills into a project, starts a linked chat there, and returns to every project", async () => {
    await using stack = new AsyncDisposableStack();
    const { screen, heading, newThreadId, startThread } = await renderProjectSidebar(stack);
    await userEvent.click(screen.getByText(cases[0]!.title));

    const ref = scopeThreadRef(environmentId, newThreadId);
    await vi.waitFor(() =>
      expect(caseLinks.forDraft(appAtomRegistry, ref, hiddenProjectId)?.key).toMatchObject({
        scope: `${APP_ID}/general`,
        key: "1",
      }),
    );
    caseLinks.clear(appAtomRegistry, ref);
    startThread.mockClear();
    await expect.element(screen.getByText("Alla projekt")).toBeVisible();
    await expect.element(screen.getByText(cases[0]!.title)).toBeVisible();
    expect(screen.getByText(cases[1]!.title).elements()).toHaveLength(0);
    await expect.element(screen.getByText("Projekt · 1 fastighet")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: cases[0]!.title })).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Översikt", exact: true }))
      .not.toBeInTheDocument();
    expect(appTool).not.toHaveBeenCalledWith(
      environmentId,
      app.showCaseTool,
      `${APP_ID}.files.list`,
      expect.anything(),
    );
    for (const name of ["Chattar", "Fastigheter", "Appar"]) {
      await expect.element(heading(name)).toBeVisible();
    }
    expect(screen.getByText("Geoteknik för Gustavshem 6").elements()).toHaveLength(1);
    await expect.element(screen.getByText("Äldre chatt om bygglov")).toBeVisible();
    expect(screen.getByText("Snabbfråga om taxering").elements()).toHaveLength(0);
    await expect.element(screen.getByText("Gustavshem 6", { exact: true })).toBeVisible();
    expect(screen.getByText("Viby 19:3").elements()).toHaveLength(0);
    await expect.element(screen.getByText("Bygglovschecklista", { exact: true })).toBeVisible();
    const changeLinks = vi.mocked(changeProject).mockResolvedValue(true);
    const dialog = page.getByRole("dialog");
    await screen.getByRole("button", { name: "Projektåtgärder" }).click();
    await page.getByRole("menuitem", { name: "Redigera projekt" }).click();
    await expect
      .element(dialog.getByRole("textbox", { name: "Beskrivning" }))
      .toHaveValue("Original");
    await dialog.getByRole("textbox", { name: "Projektledare" }).fill("Anna");
    await dialog.getByRole("button", { name: "Spara ändringar" }).click();
    expect(changeLinks).toHaveBeenLastCalledWith(
      appAtomRegistry,
      environmentId,
      APP_ID,
      expect.objectContaining({ desk: "general", key: "1" }),
      { action: "update", projectDetails: { revision: 3, lead: "Anna", start: "", end: "" } },
    );
    await userEvent.click(screen.getByRole("button", { name: "Koppla fastighet" }));
    await expect.element(dialog.getByRole("checkbox", { name: /Gustavshem/ })).toBeDisabled();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Viby 19:3/ }));
    await userEvent.click(dialog.getByRole("checkbox", { name: /Viby 19:1/ }));
    await userEvent.click(dialog.getByRole("button", { name: /Länka/ }));
    expect(changeLinks).toHaveBeenLastCalledWith(
      appAtomRegistry,
      environmentId,
      APP_ID,
      expect.objectContaining({ desk: "general", key: "1" }),
      { action: "linkProperties", properties: ["prop-viby-19-3", "prop-viby-19-1"] },
    );
    await screen.getByRole("button", { name: /Fastighetsåtgärder · Gustavshem/ }).click();
    await page.getByRole("menuitem", { name: "Koppla bort fastighet" }).click();
    await userEvent.click(dialog.getByRole("button", { name: "Koppla bort fastighet" }));
    expect(changeLinks).toHaveBeenLastCalledWith(
      appAtomRegistry,
      environmentId,
      APP_ID,
      expect.objectContaining({ desk: "general", key: "1" }),
      { action: "unlinkProperties", properties: ["prop-gustavshem-6"] },
    );

    await userEvent.click(screen.getByRole("button", { name: "Ny chatt" }));
    expect(startThread).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(environmentId, hiddenProjectId),
    );
    await vi.waitFor(() => expect(appAtomRegistry.get(caseLinks.pending)).toHaveLength(1));
    expect(hoisted.linkCase).not.toHaveBeenCalled();

    appAtomRegistry.set(hoisted.newChatShell!, { issues: [] });
    await vi.waitFor(() => expect(hoisted.linkCase).toHaveBeenCalledTimes(1));
    const link = hoisted.linkCase.mock.calls[0]![1] as PendingCaseLink;
    expect(link).toMatchObject({
      threadRef: scopeThreadRef(environmentId, newThreadId),
      projectId: hiddenProjectId,
      key: { tracker: "executor", host: "executor", scope: `${APP_ID}/general`, key: "1" },
      displayKey: "#1",
      title: cases[0]!.title,
    });
    expect(link.url).toContain(`/${environmentId}/pages/${app.showCaseTool}`);
    await vi.waitFor(() => expect(appAtomRegistry.get(caseLinks.pending)).toEqual([]));
    appAtomRegistry.set(hoisted.newChatShell!, { issues: [] });
    expect(hoisted.linkCase).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Alla projekt" }));

    await expect.element(heading("Projekt")).toBeVisible();
    await expect.element(screen.getByText(cases[1]!.title)).toBeVisible();
    await expect.element(screen.getByText("Snabbfråga om taxering")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Visa alla", exact: true }))
      .toHaveAttribute("href", expect.stringContaining(`/pages/${app.overviewTool}`));
    expect(screen.getByText("Alla projekt").elements()).toHaveLength(0);
    expect(screen.getByText("Filer").elements()).toHaveLength(0);

    expect(screen.getByText(closedCase.title).elements()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Avslutade" }));
    await userEvent.click(screen.getByText(closedCase.title));
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe(
        `/${environmentId}/pages/${app.showCaseTool}`,
      );
      expect(screen.router!.state.location.search).toMatchObject({
        args: { desk: closedCase.desk, key: closedCase.key },
      });
    });
    await expect.element(screen.getByText("Alla projekt")).toBeVisible();
    await expect.element(screen.getByText("Avslutad", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Koppla fastighet" }));
    await userEvent.fill(dialog.getByRole("searchbox"), "Fålhagen 12:3");
    await expect.element(dialog.getByRole("button", { name: "Skapa och koppla" })).toBeEnabled();
    await userEvent.click(dialog.getByRole("button", { name: "Skapa och koppla" }));
    expect(changeLinks).toHaveBeenLastCalledWith(
      appAtomRegistry,
      environmentId,
      APP_ID,
      expect.objectContaining({ desk: closedCase.desk, key: "9" }),
      { action: "linkProperties", properties: [], create: { title: "Fålhagen 12:3" } },
    );
    await expect.element(screen.getByRole("button", { name: "Ny chatt" })).toBeEnabled();
  });

  it("keeps closed projects usable and requires confirmation before moving one to Trash", async () => {
    using stack = new DisposableStack();
    stack.defer(() => appAtomRegistry.set(planaSidebarView(environmentId, APP_ID), ROOT_VIEW));
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    vi.mocked(isPlanaAuthConfigured).mockReturnValue(true);
    stack.defer(() => vi.mocked(isPlanaAuthConfigured).mockReset());
    const states = [
      cases[0]!.state,
      { name: "Avbruten", category: "closed", closeReason: "canceled" },
      { ...closedCase.state, closeReason: "completed" },
    ];
    const project = Atom.make<ProjectCase>({
      ...cases[0]!,
      states,
      supportsProjectDeletion: true,
    }).pipe(Atom.keepAlive);
    const detail = Atom.map(project, (item) => AsyncResult.success<unknown>(item));
    const list = Atom.family((state: string) =>
      Atom.map(project, (item) =>
        AsyncResult.success<unknown>({
          supportsProjectDeletion: true,
          items: state === (item.deletedAt ? "deleted" : item.state.category) ? [item] : [],
        }),
      ),
    );
    const property = Atom.make({ ...properties[0]!, archived: false }).pipe(Atom.keepAlive);
    const propertyList = Atom.family((includeArchived: boolean) =>
      Atom.map(property, (item) =>
        AsyncResult.success<unknown>({ items: includeArchived || !item.archived ? [item] : [] }),
      ),
    );
    const save = vi
      .mocked(saveProperty)
      .mockClear()
      .mockImplementation(async (registry, _env, _app, change) => {
        registry.update(property, (item) => ({ ...item, ...change }));
        return true;
      });
    vi.mocked(appTool)
      .mockClear()
      .mockImplementation((env, tool, name, args = {}) => {
        if (name === `${APP_ID}.properties.list`)
          return propertyList(args["includeArchived"] === true);
        if (name === `${APP_ID}.cases.list`) return list(String(args["state"]));
        if (name === `${APP_ID}.cases.get`) return detail;
        return fakeAppTool(env, tool, name, args);
      });
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(new Map());
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());
    const change = vi
      .mocked(changeProject)
      .mockClear()
      .mockImplementation(async (registry, _env, _app, _project, mutation) => {
        registry.update(project, (item) => {
          if (mutation.action === "setState") {
            return {
              ...item,
              state: states.find((state) => state.name === mutation.state)!,
            };
          }
          if (mutation.action === "update") return { ...item, title: mutation.title ?? item.title };
          return { ...item, deletedAt: mutation.action === "delete" ? "2026-12-10" : null };
        });
        return true;
      });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ConfirmDialogHost />
        <ProjectTrash target={target} />
        <SidebarProvider>
          <div className="w-72 bg-sidebar text-sidebar-foreground">
            <PlanaProjectSidebar target={target} onNavigate={vi.fn()} />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    const button = (name: string) => screen.getByRole("button", { name, exact: true });
    const choose = async (name: string) => {
      await userEvent.click(button("Project actions"));
      await userEvent.click(page.getByRole("menuitem", { name, exact: true }));
    };
    const propertyMenu = (title: string) => button("Property actions · " + title);
    (propertyMenu(properties[0]!.title).element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await page.getByRole("menuitem", { name: "Rename" }).click();
    const rename = page.getByRole("dialog");
    await expect.element(rename.getByRole("textbox")).toHaveValue(properties[0]!.title);
    await expect.element(rename.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await rename.getByRole("textbox").fill("  New name  ");
    await rename.getByRole("button", { name: "Save changes" }).click();
    for (const choice of ["Cancel", "Confirm"]) {
      await propertyMenu("New name").click();
      await page.getByRole("menuitem", { name: "Delete property" }).click();
      const confirmation = page.getByRole("alertdialog");
      await expect.element(confirmation).toBeVisible();
      expect(confirmation.element().textContent).toContain("New name");
      await confirmation.getByRole("button", { name: choice }).click();
      if (choice === "Cancel") expect(save).toHaveBeenCalledTimes(1);
    }
    await expect.element(propertyMenu("New name")).not.toBeInTheDocument();
    await button("Trash").click();
    await button("Restore property").click();
    await expect.element(propertyMenu("New name")).toBeVisible();
    await button("Trash").click();
    expect(save.mock.calls.map((call) => call[3])).toEqual([
      { id: properties[0]!.id, title: "New name" },
      { id: properties[0]!.id, archived: true },
      { id: properties[0]!.id, archived: false },
    ]);
    vi.mocked(appTool).mockClear();
    const title = screen.getByText(cases[0]!.title, { exact: true });
    expect(button("Closed").elements()).toHaveLength(0);
    await userEvent.click(title);
    await choose("Close project");
    await expect.element(screen.getByText("Avslutad", { exact: true })).toBeVisible();
    await expect.element(button("New chat")).toBeEnabled();
    await choose("Reopen project");
    await expect.element(screen.getByText("Öppen", { exact: true })).toBeVisible();
    await choose("Delete project");
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().textContent).toContain(cases[0]!.title);
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(change).toHaveBeenCalledTimes(2);
    await choose("Rename");
    await expect.element(rename.getByRole("textbox")).toHaveValue(cases[0]!.title);
    await rename.getByRole("textbox").fill("  New project name  ");
    change.mockResolvedValueOnce(false);
    await rename.getByRole("button", { name: "Save changes" }).click();
    await expect.element(rename.getByText("Could not update project.")).toBeVisible();
    await rename.getByRole("button", { name: "Save changes" }).click();
    await expect.element(rename).not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: "New project name" })).toBeVisible();
    await choose("Delete project");
    await userEvent.click(dialog.getByRole("button", { name: "Confirm" }));
    await expect.element(button("New project")).toBeVisible();
    expect(button("Deleted projects").elements()).toHaveLength(0);
    expect(change).toHaveBeenLastCalledWith(
      appAtomRegistry,
      environmentId,
      APP_ID,
      expect.objectContaining({ desk: "general", key: "1" }),
      { action: "delete" },
    );
    expect(appTool).not.toHaveBeenCalledWith(
      environmentId,
      app.showCaseTool,
      `${APP_ID}.cases.list`,
      expect.objectContaining({ state: "deleted" }),
    );
    await userEvent.click(button("Trash"));
    await userEvent.click(screen.getByText("New project name", { exact: true }));
    await expect.element(screen.getByText("Deleted", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Geoteknik för Gustavshem 6")).toBeVisible();
    expect(button("New chat").elements()).toHaveLength(0);
    expect(button("Link property").elements()).toHaveLength(0);
    await userEvent.click(button("Restore project"));
    await expect.element(button("New chat")).toBeEnabled();
    expect(change.mock.calls.map((call) => call[4])).toEqual([
      { action: "setState", state: "Avslutad" },
      { action: "setState", state: "Öppen" },
      { action: "update", title: "New project name" },
      { action: "update", title: "New project name" },
      { action: "delete" },
      { action: "restore" },
    ]);
  });

  it("retries uploads in the saved folder without creating a second property", async () => {
    using stack = new DisposableStack();
    vi.mocked(isPlanaAuthConfigured).mockReturnValue(true);
    vi.mocked(resolvePolicyApiUrl).mockReturnValue("https://policy.example");
    stack.defer(() => vi.mocked(isPlanaAuthConfigured).mockReset());
    stack.defer(() => vi.mocked(resolvePolicyApiUrl).mockReset());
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
      if (!(input instanceof URL) || input.origin !== "https://policy.example")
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

  it("restores off-page favorites as links without starting a project draft", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await page.viewport(880, 850);
    const items = Array.from({ length: 151 }, (_, i) => ({
      id: String(i),
      title: "Building " + i,
    }));
    const firstPage = AsyncResult.success({ items: items.slice(0, 150), nextCursor: "second" });
    const many = Atom.make(firstPage);
    const projects = Atom.make(AsyncResult.success({ items: cases, nextCursor: "" }));
    vi.mocked(showMoreItems).mockImplementationOnce(() => {
      appAtomRegistry.set(many, AsyncResult.success({ items, nextCursor: "" }));
    });
    vi.mocked(appTool).mockImplementation((env, tool, name, args) =>
      name === APP_ID + ".properties.list"
        ? many
        : name === APP_ID + ".cases.list" && args?.["state"] !== "closed"
          ? projects
          : fakeAppTool(env, tool, name, args),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());

    const sidebar = (key: string) => (
      <AppAtomRegistryProvider key={key}>
        <SidebarProvider>
          <div className="w-72 bg-sidebar text-sidebar-foreground">
            <PlanaProjectSidebar target={target} onNavigate={vi.fn()} />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>
    );

    await using screen = await render(sidebar("initial"));
    await expect.element(screen.getByText("Building 4", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Building 5", { exact: true })).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Show all", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Properties" });
    const search = panel.getByRole("searchbox");
    const result = (index: number) =>
      panel.getByRole("link", { name: "Building " + index, exact: true });
    const more = panel.getByRole("button", { name: "Show more" });
    await expect.element(result(49)).toBeVisible();
    await expect.element(result(50)).not.toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();
    result(49).element().focus();
    await expect.element(result(50)).toBeInTheDocument();
    await userEvent.keyboard("{Tab}{Tab}");
    await expect.element(result(50)).toHaveFocus();
    await expect.element(more).not.toBeInTheDocument();
    result(99).element().scrollIntoView();
    await expect.element(result(149)).toBeInTheDocument();
    await expect.element(more).toBeInTheDocument();
    expect(showMoreItems).not.toHaveBeenCalled();

    await search.fill("building 149");
    await expect.element(result(149)).toBeVisible();
    await search.fill("");
    await expect.element(result(0)).toBeVisible();
    await expect.element(result(50)).not.toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();
    await search.fill("building 150");
    await more.click();
    await expect.element(result(150)).toBeVisible();
    await expect.element(panel.getByText("Building 4", { exact: true })).not.toBeInTheDocument();
    await panel.getByRole("button", { name: "Add to favorites" }).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("heading", { name: "Favorites" })).toBeVisible();
    await expect.element(screen.getByText("Building 150")).toBeVisible();
    appAtomRegistry.set(many, firstPage);
    await screen.rerender(sidebar("reload"));
    await expect.element(screen.getByRole("link", { name: "Building 150" })).toBeVisible();
    expect(showMoreItems).toHaveBeenCalledTimes(1);
    await screen.getByRole("button", { name: "Remove from favorites" }).click();
    await expect
      .element(screen.getByRole("heading", { name: "Favorites" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Add to favorites" }).first().click();
    appAtomRegistry.set(
      projects,
      AsyncResult.success({ items: cases.slice(1), nextCursor: "second" }),
    );
    await screen.rerender(sidebar("missing-project"));
    await expect
      .element(screen.getByRole("link", { name: cases[0]!.title }))
      .toHaveAttribute("href", expect.stringContaining(APP_ID + ".show_case"));
    await screen.getByRole("button", { name: "Remove from favorites" }).click();
    const withOverview = {
      ...apps[0]!,
      rows: [
        {
          id: "overview",
          pageTool: APP_ID + ".property_overview",
          title: "Fastighetsöversikt",
          arguments: {},
        },
        {
          id: "new-property",
          action: "create" as const,
          pageTool: APP_ID + ".show_property",
          title: "Ny fastighet",
          arguments: { mode: "create" },
        },
      ],
      pages: [
        ...apps[0]!.pages,
        {
          pageTool: APP_ID + ".property_overview",
          title: "Fastighetsöversikt",
          resourceUri: "ui://overview",
          sidebar: true,
        },
      ],
    };
    const primary = findPropertyApp([withOverview])!;
    const secondary = {
      id: "other",
      pages: withOverview.pages.map((page) => ({
        ...page,
        pageTool: page.pageTool.replace(APP_ID, "other"),
      })),
      rows: [{ ...withOverview.rows[0]!, pageTool: "other.property_overview" }],
    };
    expect(sidebarAppEntries(secondary, primary)).toEqual(secondary);
    await screen.rerender(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <PlanaProjectSidebar
            target={{
              ...target,
              app: primary,
              createPropertyRow: "new-property",
              sidebarApps: [sidebarAppEntries(withOverview, primary)],
            }}
            onNavigate={vi.fn()}
          />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Fastighetsöversikt")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Ny fastighet")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("link", { name: "New property", exact: true }))
      .toHaveAttribute("href", expect.stringContaining(".show_property?row=new-property"));
    expect(
      screen
        .getByRole("link", { name: "Show all", exact: true })
        .elements()
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      `/${environmentId}/pages/${APP_ID}.overview`,
      `/${environmentId}/pages/${APP_ID}.property_overview`,
    ]);
    await screen.getByRole("button", { name: "Search · Properties" }).click();
    await expect.element(panel.getByRole("searchbox")).toHaveValue("");
    await userEvent.keyboard("{Escape}");
  });

  it("keeps municipal cases in the compact sidebar without property queries or actions", async () => {
    using stack = new DisposableStack();
    vi.mocked(isPlanaAuthConfigured).mockReturnValue(true);
    stack.defer(() => vi.mocked(isPlanaAuthConfigured).mockReset());
    vi.mocked(resolvePolicyApiUrl).mockReturnValue("https://policy.example");
    stack.defer(() => vi.mocked(resolvePolicyApiUrl).mockReset());
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    stack.defer(() => appAtomRegistry.set(planaSidebarView(environmentId, APP_ID), ROOT_VIEW));
    const municipal: McpAppPagesApp = {
      ...apps[0]!,
      projectTool: app.showCaseTool,
      pages: apps[0]!.pages
        .filter((p) => p.pageTool !== app.showPropertyTool)
        .map((p) => ({ ...p, readOnly: true })),
    };
    expect(findProjectApp([municipal])).toBeNull();
    const hostedBoard = {
      id: "municipal-dev",
      rows: [],
      pages: apps[0]!.pages
        .filter((p) => p.pageTool !== app.showPropertyTool)
        .map((page) => ({
          ...page,
          pageTool: page.pageTool.replace(APP_ID, "municipal-dev"),
          resourceUri: "ui://municipality-base/board.html",
        })),
    };
    expect(findProjectApp([hostedBoard])).toEqual({
      id: "municipal-dev",
      showCaseTool: "municipal-dev.show_case",
      overviewTool: "municipal-dev.overview",
      showPropertyTool: null,
    });
    expect(findProjectApp([{ ...hostedBoard, pages: hostedBoard.pages.slice(0, 1) }])).toBeNull();
    const board = {
      ...municipal,
      pages: [
        ...municipal.pages,
        ...["properties.suggest", "properties.resolve"].map((name) => ({
          pageTool: APP_ID + "." + name,
          title: name,
          resourceUri: "ui://overview",
          sidebar: false,
          readOnly: true as const,
        })),
      ],
    };
    const primary = findProjectApp([board])!;
    const record = { desk: "bygglov", key: "5" };
    const project = { app: primary.id, ...record };
    const result = caseResultForPage(environmentId, primary.showCaseTool, { project });
    expect(result).not.toBeNull();
    expect(result).toBe(caseResultForPage(environmentId, primary.showCaseTool, record));
    expect(
      caseResultForPage(environmentId, primary.showCaseTool, {
        ...record,
        project: { ...project, app: "other" },
      }),
    ).toBeNull();
    expect(result).not.toBe(caseResultForPage(environmentId, "other.show_case", record));
    vi.mocked(appTool).mockClear().mockImplementation(fakeAppTool);
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useNewThreadHandler).mockReturnValue(startThread);
    appAtomRegistry.set(planaSidebarView(environmentId, APP_ID), ROOT_VIEW);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <PlanaProjectSidebar
            target={{
              ...target,
              app: primary,
              apps: [board],
              sidebarApps: [sidebarAppEntries(board, primary)],
            }}
            onNavigate={vi.fn()}
          />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { locale: "sv" },
    );
    await expect.element(screen.getByText("Ärenden", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Ärendebord", exact: true }))
      .toHaveAttribute("href", expect.stringContaining("/pages/" + app.overviewTool));
    const toggle = screen.getByRole("button", { name: "Ärenden", exact: true });
    await toggle.click();
    await expect.element(screen.getByRole("link", { name: "Ärendebord" })).toBeVisible();
    await toggle.click();
    await screen.getByRole("button", { name: "Nytt ärende" }).click();
    const dialog = page.getByRole("dialog", { name: "Nytt ärende" });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText("Fastighetsbeteckning")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Välj mapp" })).toBeVisible();
    await dialog.getByRole("button", { name: "Avbryt" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(screen.getByText("Fastigheter", { exact: true })).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Nytt projekt" }))
      .not.toBeInTheDocument();
    expect(
      vi.mocked(appTool).mock.calls.some(([, , name]) => name.endsWith(".properties.list")),
    ).toBe(false);
    await screen.getByText(cases[0]!.title).click();
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/env-spike/chat-case1"),
    );
    expect(startThread).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Ny chatt", exact: true }).click();
    expect(startThread).toHaveBeenCalledOnce();
  });

  it("confirms case removal and restores it through the native case menu", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    vi.mocked(isPlanaAuthConfigured).mockReturnValue(true);
    stack.defer(() => vi.mocked(isPlanaAuthConfigured).mockReset());
    const municipal = {
      ...app,
      id: "municipal-dev",
      showCaseTool: "municipal-dev.show_case",
      showPropertyTool: null,
    };
    const view = planaSidebarView(environmentId, municipal.id);
    const record: ProjectCase = {
      ...cases[0]!,
      desk: "bygglov",
      displayKey: "BL 2026-7",
      supportsProjectDeletion: true,
    };
    const current = Atom.make(AsyncResult.success(record));
    appAtomRegistry.set(view, openProjectView(record));
    stack.defer(() => appAtomRegistry.set(view, ROOT_VIEW));
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());
    vi.mocked(appTool).mockImplementation((env, tool, name, args) =>
      name === "municipal-dev.cases.get" ? current : fakeAppTool(env, tool, name, args),
    );
    const change = vi.mocked(changeProject).mockReset().mockResolvedValue(true);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ConfirmDialogHost />
        <SidebarProvider>
          <PlanaProjectSidebar target={{ ...target, app: municipal }} onNavigate={vi.fn()} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    await screen.getByRole("button", { name: "Case actions" }).click();
    await page.getByRole("menuitem", { name: "Delete case" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().textContent).toContain(record.displayKey);
    expect(change).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Confirm" }).click();
    expect(change).toHaveBeenLastCalledWith(
      appAtomRegistry,
      environmentId,
      municipal.id,
      expect.objectContaining({ key: record.key }),
      { action: "delete" },
    );
    appAtomRegistry.set(current, AsyncResult.success({ ...record, deletedAt: "2026-12-30" }));
    appAtomRegistry.set(view, openProjectView(record));
    await screen.getByRole("button", { name: "Restore case" }).click();
    expect(change).toHaveBeenLastCalledWith(
      appAtomRegistry,
      environmentId,
      municipal.id,
      expect.objectContaining({ key: record.key }),
      { action: "restore" },
    );
  });

  it("opens accessible assessment chats and case files, keeping other officers' reviews read-only", async () => {
    using stack = new DisposableStack();
    const municipal = {
      ...app,
      id: "municipal-dev",
      showCaseTool: "municipal-dev.show_case",
      showPropertyTool: null,
    };
    const view = planaSidebarView(environmentId, municipal.id);
    stack.defer(() => appAtomRegistry.set(view, ROOT_VIEW));
    const record = { ...cases[0]!, desk: "bygglov", states: [] };
    const caseAtom = caseResultForPage(environmentId, municipal.showCaseTool, {
      desk: record.desk,
      key: record.key,
    })!;
    appAtomRegistry.set(caseAtom, { case: record });
    stack.defer(() => appAtomRegistry.set(caseAtom, null));
    appAtomRegistry.set(view, openProjectView(record));
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    const ref = scopeThreadRef(environmentId, ThreadId.make("review-chat"));
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: ref });
    stack.defer(() => vi.mocked(useThreadRouteTarget).mockReset());
    vi.mocked(useQuietThreadShells).mockReturnValue([
      shell(ref.threadId, "Review", "2026-12-10T11:00:00.000Z", [
        { ...case1Link(), scope: "municipal-dev/bygglov", key: record.key },
      ]),
    ]);
    const key = "orgs/demo/files/Projects/draft/Plans/Garage.pdf";
    const files = Atom.make(
      AsyncResult.success({
        items: [{ key, name: "Projects/draft/Plans/Garage.pdf", source: "files" }],
      }),
    );
    const current = Atom.make(AsyncResult.success(record));
    vi.mocked(appTool).mockImplementation((env, tool, name, args) => {
      if (name === "municipal-dev.files.list") return files;
      if (name === "municipal-dev.cases.get") return current;
      return fakeAppTool(env, tool, name, args);
    });
    const open = vi.spyOn(useRightPanelStore.getState(), "openProjectFile");
    stack.defer(() => open.mockRestore());
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());
    const items = [
      {
        assessmentId: "initial-a",
        persisted: true,
        assessment:
          "Original opinion\n\n[Drawing](/mnt/plana/files/Projects/draft/Plans/Garage.pdf)\n\n[Private](/scratch/Garage.pdf)",
      },
      {
        assessmentId: "review-1798576200000-review-chat",
        persisted: true,
        assessment: "Updated opinion",
      },
    ];
    vi.mocked(useEnvironmentQuery).mockImplementation((atom) => ({
      data: atom === null ? null : { content: [], structuredContent: { items } },
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
      refresh: () => {},
    }));
    stack.defer(() => vi.mocked(useEnvironmentQuery).mockReset());
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <PlanaProjectSidebar target={{ ...target, app: municipal }} onNavigate={vi.fn()} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { locale: "sv" },
    );
    await expect.element(screen.getByRole("button", { name: "Ny bedömning" })).toBeEnabled();
    await expect.element(screen.getByText("Review", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Första bedömning" }).click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Original opinion")).toBeVisible();
    await dialog.getByRole("button", { name: "Garage.pdf" }).click();
    expect(open).toHaveBeenCalledExactlyOnceWith(ref, {
      appId: municipal.id,
      desk: record.desk,
      caseKey: record.key,
      key,
      name: "Plans/Garage.pdf",
    });
    open.mockClear();
    await screen.getByRole("button", { name: /2026/ }).click();
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/env-spike/review-chat"),
    );
    await screen.getByRole("button", { name: "Plans/Garage.pdf" }).click();
    expect(open).toHaveBeenCalledWith(ref, {
      appId: municipal.id,
      desk: record.desk,
      caseKey: record.key,
      key,
      name: "Plans/Garage.pdf",
    });
  });

  it("promotes a property only while its tool and environment are active", async () => {
    const items = Array.from({ length: 6 }, (_, i) => ({ id: String(i), title: "Property " + i }));
    const listing = Atom.make(AsyncResult.success({ items }));
    vi.mocked(appTool).mockImplementation((env, tool, name, args) =>
      name === APP_ID + ".properties.list" ? listing : fakeAppTool(env, tool, name, args),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(new Map());
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());

    const root = createRootRoute({
      component: () => (
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <PlanaProjectSidebar target={target} onNavigate={vi.fn()} />
          </SidebarProvider>
        </AppAtomRegistryProvider>
      ),
    });
    const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
    const route = createRoute({
      getParentRoute: () => chat,
      path: "$environmentId/pages/$pageTool",
    });
    const url = (env: string, tool: string) =>
      `/${env}/pages/${tool}?args=${encodeURIComponent(JSON.stringify({ id: "5" }))}`;
    const current = url(environmentId, app.showPropertyTool);
    const history = createMemoryHistory({ initialEntries: [current] });
    const router = createRouter({
      routeTree: root.addChildren([chat.addChildren([route])]),
      history,
    });
    // The default test router has no app-page match.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const selected = screen.getByRole("link", { name: "Property 5" });
    await expect.element(selected).toBeVisible();
    history.push(url(environmentId, app.showCaseTool));
    await expect.element(selected).not.toBeInTheDocument();
    history.push(current);
    await expect.element(selected).toBeVisible();
    history.push(url("another-environment", app.showPropertyTool));
    await expect.element(selected).not.toBeInTheDocument();
  });

  it("keeps pages shut without permission to operate", async () => {
    vi.mocked(appTool).mockImplementation(fakeAppTool);
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(false);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <PlanaProjectSidebar target={target} onNavigate={vi.fn()} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { locale: "sv" },
    );

    for (const name of [
      /^Gustavshem 6\s?Stockholm$/,
      /^Bygglovschecklista$/,
      /^Viby etapp 2\s?3 kvar$/,
    ]) {
      await expect.element(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: /Fastighetsåtgärder/ }).elements()).toHaveLength(0);
    const links = screen.getByRole("link").elements();
    expect(links.filter((link) => link.getAttribute("href")?.includes("/pages/"))).toEqual([]);
  });

  it("keeps the active project open when switching to a multi-linked chat and clears on unrelated chats", async () => {
    using stack = new DisposableStack();
    stack.defer(() => {
      appAtomRegistry.set(planaSidebarView(environmentId, APP_ID), ROOT_VIEW);
      appAtomRegistry.set(hoisted.catalog!, null);
    });

    const case3Link: ThreadIssueLink = {
      ...case1Link(),
      key: "3",
      url: "https://executor.example/cases/3",
      displayKey: "#3",
      title: cases[1]!.title,
    };
    const multiLinkedChat = shell(
      "chat-shared",
      "Gemensam detaljplanefråga",
      "2026-12-10T11:30:00.000Z",
      [case1Link(), case3Link],
    );
    const looseChat = shells[0]!;

    appAtomRegistry.set(hoisted.catalog!, {
      environmentId,
      pages: { _tag: "ready", server: "executor", apps },
      hidden: [],
      shown: apps,
      loadingPropertyRow: false,
      app,
    });
    vi.mocked(appTool).mockImplementation(fakeAppTool);
    vi.mocked(useQuietThreadShells).mockReturnValue([looseChat, multiLinkedChat]);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [environmentId, { environment: { capabilities: { issueLinkedThreads: true } } }],
      ]) as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useEnvironmentQuery).mockImplementation(() => ({
      data: null,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: false,
      refresh: () => {},
    }));
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());

    function ChatProbe({ thread }: { readonly thread: EnvironmentThreadShell | undefined }) {
      const chat = usePlanaChat(thread);
      return <output data-testid="plana-chat-title">{chat?.title ?? "none"}</output>;
    }

    const renderView = (thread: EnvironmentThreadShell | undefined) => (
      <AppAtomRegistryProvider>
        <ChatProbe thread={thread} />
        <SidebarProvider>
          <PlanaProjectSidebar target={target} onNavigate={vi.fn()} />
        </SidebarProvider>
      </AppAtomRegistryProvider>
    );

    await using screen = await render(renderView(undefined));

    await userEvent.click(screen.getByText(cases[0]!.title, { exact: true }));
    await expect.element(screen.getByRole("button", { name: "All projects" })).toBeVisible();

    await screen.rerender(renderView(multiLinkedChat));
    expect(appAtomRegistry.get(planaSidebarView(environmentId, APP_ID))).toEqual(
      openProjectView({ desk: "general", key: "1", title: cases[0]!.title }),
    );
    await expect
      .element(screen.getByTestId("plana-chat-title"))
      .toHaveTextContent(`${cases[0]!.displayKey} ${cases[0]!.title}`);
    await expect.element(screen.getByRole("button", { name: "All projects" })).toBeVisible();

    appAtomRegistry.set(
      planaSidebarView(environmentId, APP_ID),
      openProjectView({ desk: "general", key: "3", title: cases[1]!.title }),
    );
    await screen.rerender(renderView(multiLinkedChat));
    expect(appAtomRegistry.get(planaSidebarView(environmentId, APP_ID))).toEqual(
      openProjectView({ desk: "general", key: "3", title: cases[1]!.title }),
    );
    await expect
      .element(screen.getByTestId("plana-chat-title"))
      .toHaveTextContent(`${cases[1]!.displayKey} ${cases[1]!.title}`);

    await screen.rerender(renderView(looseChat));
    expect(appAtomRegistry.get(planaSidebarView(environmentId, APP_ID))).toEqual(ROOT_VIEW);
    await expect.element(screen.getByTestId("plana-chat-title")).toHaveTextContent("none");
    await expect.element(screen.getByRole("button", { name: "New project" })).toBeVisible();

    await screen.rerender(renderView(multiLinkedChat));
    expect(appAtomRegistry.get(planaSidebarView(environmentId, APP_ID))).toEqual(ROOT_VIEW);
    await expect.element(screen.getByTestId("plana-chat-title")).toHaveTextContent("none");
  });
});
