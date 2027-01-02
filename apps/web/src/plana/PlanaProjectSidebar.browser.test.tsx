import appCss from "../index.css?inline";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  IssueTrackerKind,
  McpServerName,
  ProjectId,
  ThreadId,
  type McpAppPagesApp,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { SidebarProvider } from "../components/ui/sidebar";
import { DraftId } from "../composerDraftStore";
import { sidebarCatalog } from "../mcpAppPages/pageLinks";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentThreadRefs, useServerConfigs } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { makeThreadFixture } from "../test-fixtures";
import { PlanaProjectSidebar } from "./PlanaProjectSidebar";
import { findPropertyApp, ROOT_VIEW } from "./projectSidebar.logic";
import { appTool, enterPlanaPage, planaSidebarView } from "./projectSidebarState";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/query", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
const openScratchProject = vi.hoisted(() => vi.fn<() => Promise<{ id: string } | null>>());
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ openScratchProject }),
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
  return {
    ...actual,
    appTool: vi.fn(),
    projectCaseRead: (_environmentId, app, desk, key) =>
      Atom.make(
        AsyncResult.success({
          content: [],
          structuredContent: toolData(`${app.id}.page.cases.get`, { desk, key }),
        }),
      ),
  };
});

const environmentId = EnvironmentId.make("env-spike");
const hiddenProjectId = ProjectId.make("plana-hidden-t3-project");
vi.mock("../auth/planaAuthClient", () => ({ usePlanaAuth: () => ({ userId: null }) }));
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
  properties: [],
};

const properties = [
  { id: "prop-gustavshem-6", title: "Gustavshem 6", subtitle: "Stockholm", archived: false },
  { id: "prop-viby-19-3", title: "Viby 19:3", subtitle: "Örebro" },
  { id: "prop-viby-19-1", title: "Viby 19:1", subtitle: "Örebro" },
];

const toolData = (name: string, args: Record<string, unknown>): unknown => {
  switch (name) {
    case `${APP_ID}.page.cases.list`:
      return args["state"] === "closed"
        ? { items: [closedCase] }
        : { items: cases, hasClosed: true };
    case `${APP_ID}.page.cases.get`:
      return args["key"] === closedCase.key
        ? closedCase
        : (cases.find((item) => item.key === args["key"]) ?? null);
    case `${APP_ID}.page.properties.list`:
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
  ...sidebarCatalog(
    environmentId,
    { _tag: "ready", server: McpServerName.make("executor"), apps },
    [],
  ),
  app,
  livePages: undefined,
  loading: false,
};

describe("PlanaProjectSidebar in Chromium", () => {
  it("drills into a project, starts a linked chat there, and returns to every project", async () => {
    using stack = new DisposableStack();
    stack.defer(() => appAtomRegistry.set(planaSidebarView(environmentId, APP_ID), ROOT_VIEW));
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await page.viewport(320, 900);

    vi.mocked(appTool).mockImplementation(fakeAppTool);
    vi.mocked(useEnvironmentThreadRefs).mockReturnValue(
      shells.map((t) => scopeThreadRef(environmentId, t.id)),
    );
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
    stack.defer(() => vi.mocked(useThreadRouteTarget).mockReset());

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <ConfirmDialogHost />
          <div className="w-72 bg-sidebar text-sidebar-foreground">
            <PlanaProjectSidebar threads={shells} target={target} onNavigate={onNavigate} />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { locale: "sv" },
    );
    const heading = (name: string) => screen.getByRole("heading", { name, exact: true });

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
    await expect.element(section("Hantera appar")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(section("Checklistor")).toHaveAttribute("aria-expanded", "false");
    await section("Checklistor").click();
    await expect.element(screen.getByRole("link", { name: "Ny checklista" })).toBeVisible();
    for (const [label, action] of [
      ["Nytt projekt", "newProject"],
      ["Ny fastighet", "newProperty"],
    ] as const) {
      const link = screen.getByRole("link", { name: label });
      const url = new URL(link.element().getAttribute("href")!, window.location.href);
      expect(url.pathname).toBe(`/${environmentId}/pages/${app.overviewTool}`);
      expect(JSON.parse(url.searchParams.get("args")!)).toEqual({ action });
    }
    await propertiesToggle.click();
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
    await expect.element(screen.getByRole("button", { name: "Hantera appar" })).toBeVisible();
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

    const scratch = Promise.withResolvers<{ id: string }>();
    openScratchProject
      .mockReturnValueOnce(scratch.promise)
      .mockResolvedValue({ id: hiddenProjectId });
    await userEvent.click(screen.getByText(cases[0]!.title));
    await expect.element(heading("Projekt")).toBeVisible();
    scratch.resolve({ id: hiddenProjectId });
    await expect.element(screen.getByText("Alla projekt")).toBeVisible();

    const linkedDraft = {
      initialIssue: {
        tracker: "executor",
        host: "executor",
        scope: `${APP_ID}/general`,
        key: "1",
        displayKey: "#1",
        title: cases[0]!.title,
        url: expect.stringContaining(`/${environmentId}/pages/${app.showCaseTool}`),
      },
    };
    expect(startThread).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(environmentId, hiddenProjectId),
      linkedDraft,
    );
    startThread.mockClear();
    await expect.element(screen.getByText(cases[0]!.title)).toBeVisible();
    expect(screen.getByText(cases[1]!.title).elements()).toHaveLength(0);
    await expect.element(screen.getByText("Projekt · 1 fastighet")).toBeVisible();
    const projectLink = screen.getByRole("link", { name: cases[0]!.title });
    const overview = screen.getByRole("link", { name: "Översikt", exact: true });
    await expect
      .element(overview)
      .toHaveAttribute("href", projectLink.element().getAttribute("href")!);
    const href = new URL(projectLink.element().getAttribute("href")!, window.location.href);
    expect(JSON.parse(href.searchParams.get("args")!)).toEqual({ desk: "general", key: "1" });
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
    await userEvent.click(screen.getByRole("button", { name: "Ny chatt" }));
    expect(startThread).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(environmentId, hiddenProjectId),
      linkedDraft,
    );
    await userEvent.click(screen.getByRole("button", { name: "Alla projekt" }));

    await expect.element(heading("Projekt")).toBeVisible();
    await expect.element(screen.getByText(cases[1]!.title)).toBeVisible();
    await expect.element(screen.getByText("Snabbfråga om taxering")).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Alla projekt" })).toBeVisible();
    expect(screen.getByText("Filer").elements()).toHaveLength(0);

    expect(screen.getByText(closedCase.title).elements()).toHaveLength(0);
    expect(appTool).not.toHaveBeenCalledWith(
      environmentId,
      app.showCaseTool,
      `${APP_ID}.page.cases.list`,
      expect.objectContaining({ state: "closed" }),
    );
    openScratchProject.mockResolvedValue(null);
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
    enterPlanaPage(
      appAtomRegistry,
      environmentId,
      app.showCaseTool,
      screen.router!.state.location.search.args,
    );
    await expect.element(screen.getByText("Alla projekt")).toBeVisible();
    await expect.element(screen.getByText("Avslutad", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Ny chatt" })).toBeEnabled();
  });

  it("keeps off-page favorites navigable until the list is complete, without seeding a draft", async () => {
    using stack = new DisposableStack();
    const key = "plana:favorites:" + JSON.stringify([null, environmentId, APP_ID]);
    const saved = { kind: "project", desk: "general", key: "42", title: "Older project" };
    localStorage.setItem(
      key,
      JSON.stringify([{ id: JSON.stringify(["project", saved.desk, saved.key]), target: saved }]),
    );
    stack.defer(() => localStorage.removeItem(key));
    const projects = Atom.make(AsyncResult.success({ items: cases, nextCursor: "more" }));
    vi.mocked(appTool).mockImplementation((env, tool, name, args) =>
      name === APP_ID + ".page.cases.list" ? projects : fakeAppTool(env, tool, name, args),
    );
    vi.mocked(useEnvironmentThreadRefs).mockReturnValue([]);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    const startThread = vi.fn();
    vi.mocked(useNewThreadHandler).mockReturnValue(startThread);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <PlanaProjectSidebar threads={[]} target={target} onNavigate={vi.fn()} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    const favorite = screen.getByRole("link", { name: saved.title });
    await expect
      .element(favorite)
      .toHaveAttribute("href", expect.stringContaining(app.showCaseTool));
    await favorite.click();
    await vi.waitFor(() =>
      expect(screen.router!.state.location.search).toMatchObject({
        args: { desk: saved.desk, key: saved.key },
      }),
    );
    expect(startThread).not.toHaveBeenCalled();
    appAtomRegistry.set(projects, AsyncResult.success({ items: cases, nextCursor: "" }));
    await expect.element(favorite).not.toBeInTheDocument();
  });

  it("keeps pages shut without permission to operate", async () => {
    vi.mocked(appTool).mockImplementation(fakeAppTool);
    vi.mocked(useEnvironmentThreadRefs).mockReturnValue(
      shells.map((t) => scopeThreadRef(environmentId, t.id)),
    );
    vi.mocked(useEnvironmentScope).mockReturnValue(false);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <PlanaProjectSidebar threads={shells} target={target} onNavigate={vi.fn()} />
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
});
