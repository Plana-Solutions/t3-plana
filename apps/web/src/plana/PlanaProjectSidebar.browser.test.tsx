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
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { DraftId } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShells, useServerConfigs } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { makeThreadFixture } from "../test-fixtures";
import { PlanaProjectSidebar } from "./PlanaProjectSidebar";
import { findPropertyApp, ROOT_VIEW } from "./projectSidebar.logic";
import {
  appTool,
  caseLinks,
  planaSidebarView,
  presignProjectFile,
  type PendingCaseLink,
} from "./projectSidebarState";

const hoisted = vi.hoisted(() => ({
  linkCase: vi.fn(),
  newChatShell: null as null | Atom.Writable<{
    readonly issues?: ReadonlyArray<ThreadIssueLink>;
  } | null>,
}));

vi.mock("../state/entities", { spy: true });
vi.mock("../state/query", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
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
  hoisted.newChatShell = shell;
  hoisted.linkCase.mockResolvedValue({ _tag: "Success" });
  return {
    ...actual,
    appTool: vi.fn(),
    presignProjectFile: vi.fn(),
    caseLinks: actual.createCaseLinkAtoms({
      threadShellAtom: () => shell,
      linkCase: hoisted.linkCase,
    }),
  };
});

const environmentId = EnvironmentId.make("env-spike");
const hiddenProjectId = ProjectId.make("plana-hidden-t3-project");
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
    sidebarSections: [{ id: "schedule", label: "Tidsplan" }],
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
  desk: "general",
  url: null,
  state: { name: "Avslutad", category: "closed" },
  properties: [],
};

const properties = [
  { id: "prop-gustavshem-6", title: "Gustavshem 6", subtitle: "Stockholm" },
  { id: "prop-viby-19-3", title: "Viby 19:3", subtitle: "Örebro" },
  { id: "prop-viby-19-1", title: "Viby 19:1", subtitle: "Örebro" },
];

const files = [
  {
    key: "files/geo.pdf",
    name: "Geoteknisk utredning Helgafjäll.pdf",
    source: "files",
    sizeBytes: 482_113,
    presignedUrl: "https://r2.example/geo.pdf?sig=1",
  },
  {
    key: "outputs/checklista.md",
    name: "Bygglovschecklista-sammanfattning.md",
    source: "agent_output",
  },
];

const toolData = (name: string, args: Record<string, unknown>): unknown => {
  switch (name) {
    case `${APP_ID}.cases.list`:
      return { items: args["state"] === "closed" ? [closedCase] : cases };
    case `${APP_ID}.cases.get`:
      return args["key"] === closedCase.key
        ? closedCase
        : (cases.find((item) => item.key === args["key"]) ?? null);
    case `${APP_ID}.properties.list`:
      return { items: properties };
    case `${APP_ID}.files.list`:
      return { items: files };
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
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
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

    const app = findPropertyApp(apps)!;
    const target = {
      environmentId,
      app,
      sidebarApps: apps.filter((other) => other.id !== app.id),
      apps,
      hidden: [],
      server: "executor",
      deskProjects: new Map([
        [`${APP_ID}/general`, scopeProjectRef(environmentId, hiddenProjectId)],
      ]),
    };
    const onNavigate = vi.fn();

    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <div className="w-72 bg-sidebar text-sidebar-foreground">
            <PlanaProjectSidebar target={target} onNavigate={onNavigate} />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { locale: "sv" },
    );
    const heading = (name: string) => screen.getByRole("heading", { name, exact: true });

    for (const name of ["Projekt", "Fastigheter", "Appar", "Chattar"]) {
      await expect.element(heading(name)).toBeVisible();
    }
    await expect.element(heading("Projekt")).toHaveStyle({ textTransform: "uppercase" });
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

    const looseChat = screen.getByRole("link", { name: "Snabbfråga om taxering" });
    const threadId = ThreadId.make("chat-loose");
    await screen.router!.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
    await expect.element(looseChat).toHaveAttribute("data-active", "true");
    await screen.router!.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("other"), threadId },
    });
    await expect.element(looseChat).toHaveAttribute("data-active", "false");

    await userEvent.click(screen.getByText(cases[0]!.title));

    await expect.element(screen.getByText("Alla projekt")).toBeVisible();
    await expect.element(screen.getByText(cases[0]!.title)).toBeVisible();
    expect(screen.getByText(cases[1]!.title).elements()).toHaveLength(0);
    await expect.element(screen.getByText("Projekt · 1 fastighet")).toBeVisible();
    await expect.element(screen.getByText("Översikt", { exact: true })).toBeVisible();
    const schedule = screen.getByRole("link", { name: "Tidsplan" });
    await expect.element(schedule).toBeVisible();
    const href = new URL(schedule.element().getAttribute("href")!, window.location.href);
    expect(JSON.parse(href.searchParams.get("args")!)).toEqual({
      desk: "general",
      key: "1",
      section: "schedule",
    });
    for (const name of ["Chattar", "Fastigheter", "Filer", "Appar"]) {
      await expect.element(heading(name)).toBeVisible();
    }
    expect(screen.getByText("Geoteknik för Gustavshem 6").elements()).toHaveLength(1);
    await expect.element(screen.getByText("Äldre chatt om bygglov")).toBeVisible();
    expect(screen.getByText("Snabbfråga om taxering").elements()).toHaveLength(0);
    await expect.element(screen.getByText("Gustavshem 6", { exact: true })).toBeVisible();
    expect(screen.getByText("Viby 19:3").elements()).toHaveLength(0);
    await expect.element(screen.getByText("Geoteknisk utredning Helgafjäll.pdf")).toBeVisible();
    await expect.element(screen.getByText("Bygglovschecklista-sammanfattning.md")).toBeVisible();
    await expect.element(screen.getByText("Bygglovschecklista", { exact: true })).toBeVisible();
    const upload = screen.getByRole("button", { name: /Geoteknisk utredning/ });
    await expect.element(upload).toHaveAttribute("title", files[0]!.name);
    await expect.element(upload.getByText("Underlag", { exact: true })).toBeVisible();
    await expect
      .element(
        screen
          .getByRole("button", { name: /Bygglovschecklista-sammanfattning/ })
          .getByText("Agent", { exact: true }),
      )
      .toBeVisible();
    // Signed on every click, never from the list's URL, and only an https: URL is opened.
    const openedTab = () => ({
      opener: window as Window | null,
      location: { href: "" },
      close: vi.fn(),
    });
    const tabs = [openedTab(), openedTab()];
    const open = vi
      .spyOn(window, "open")
      .mockReturnValueOnce(tabs[0] as unknown as Window)
      .mockReturnValueOnce(tabs[1] as unknown as Window);
    stack.defer(() => open.mockRestore());
    vi.mocked(presignProjectFile)
      .mockResolvedValueOnce("https://r2.example/geo.pdf?sig=fresh")
      .mockResolvedValueOnce("javascript:alert(1)");
    await userEvent.click(upload);
    expect(open).toHaveBeenCalledExactlyOnceWith("", "_blank");
    expect(presignProjectFile).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
      environmentId,
      pageTool: app.showCaseTool,
      name: `${APP_ID}.files.presign`,
      desk: "general",
      caseKey: "1",
      key: files[0]!.key,
    });
    await vi.waitFor(() =>
      expect(tabs[0]!.location.href).toBe("https://r2.example/geo.pdf?sig=fresh"),
    );
    expect(tabs[0]!.opener).toBeNull();
    await userEvent.click(upload);
    await vi.waitFor(() => expect(tabs[1]!.close).toHaveBeenCalledOnce());
    expect(tabs[1]!.location.href).toBe("");
    expect(appTool).toHaveBeenCalledWith(environmentId, app.showCaseTool, `${APP_ID}.files.list`, {
      desk: "general",
      caseKey: "1",
    });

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
    await expect.element(screen.getByRole("link", { name: "Alla projekt" })).toBeVisible();
    expect(screen.getByText("Filer").elements()).toHaveLength(0);

    expect(screen.getByText(closedCase.title).elements()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Avslutade" }));
    await userEvent.click(screen.getByText(closedCase.title));
    await expect.element(screen.getByText("Alla projekt")).toBeVisible();
    await expect.element(screen.getByText("Avslutad", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Ny chatt" })).toBeEnabled();
  });

  it("keeps pages shut without permission to operate", async () => {
    vi.mocked(appTool).mockImplementation(fakeAppTool);
    vi.mocked(useQuietThreadShells).mockReturnValue(shells);
    vi.mocked(useEnvironmentScope).mockReturnValue(false);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map() as unknown as ReturnType<typeof useServerConfigs>,
    );
    vi.mocked(useNewThreadHandler).mockReturnValue(vi.fn());
    const app = findPropertyApp(apps)!;
    const target = {
      environmentId,
      app,
      sidebarApps: apps.filter((other) => other.id !== app.id),
      apps,
      hidden: [],
      server: "executor",
      deskProjects: new Map([
        [`${APP_ID}/general`, scopeProjectRef(environmentId, hiddenProjectId)],
      ]),
    };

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
    const links = screen.getByRole("link").elements();
    expect(links.filter((link) => link.getAttribute("href")?.includes("/pages/"))).toEqual([]);
  });
});
