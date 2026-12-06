import {
  applyManagedClientSettings,
  filterUnlockedClientSettingsPatch,
} from "@t3tools/client-runtime/policy";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  type WorkspaceMcpAppsPayload,
} from "@t3tools/contracts";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const environment = vi.hoisted(() => ({
  id: "environment-1" as EnvironmentId,
  endpoint: "https://executor.example.test",
  listPagesRun: vi.fn(),
}));

vi.mock("./workspaceMcpEnvironment", () => ({
  workspaceMcpEnvironmentIdAtom: Atom.make(environment.id),
  workspaceMcpEndpointAtom: Atom.make(environment.endpoint),
  workspaceMcpEnvironment: {
    pages: () => Atom.make(AsyncResult.initial(true)),
    events: () => Atom.make(AsyncResult.initial(true)),
    listPages: {
      label: "environment-command:workspace-mcp:list-pages",
      run: environment.listPagesRun,
    },
  },
}));

import {
  fetchWorkspaceMcpApps,
  getWorkspaceMcpAppsSnapshot,
  parseWorkspaceMcpUiLink,
} from "./workspaceMcpApps";

const policyHiding = (locked: boolean): ManagedPolicySummary => ({
  organization: "Acme Fastigheter",
  lockedSettings: [],
  clientSettings: { planaHiddenApps: { value: ["plana-mallar"], locked } },
});

/** What the sidebar hides once a user who prefers to see every app has saved that choice. */
const hiddenFor = (policy: ManagedPolicySummary) =>
  applyManagedClientSettings({
    persisted: { ...DEFAULT_CLIENT_SETTINGS, planaHiddenApps: [] },
    persistedKeys: new Set(["planaHiddenApps"]),
    policy,
    shell: "plana",
  }).planaHiddenApps;

describe("hidden workspace MCP apps under a policy", () => {
  it("applies an organization's default to a user who has not chosen", () => {
    const resolved = applyManagedClientSettings({
      persisted: DEFAULT_CLIENT_SETTINGS,
      persistedKeys: new Set(),
      policy: policyHiding(false),
      shell: "plana",
    });
    expect(resolved.planaHiddenApps).toEqual(["plana-mallar"]);
  });

  it("lets a user override an unlocked hidden list", () => {
    expect(hiddenFor(policyHiding(false))).toEqual([]);
    expect(filterUnlockedClientSettingsPatch({ planaHiddenApps: [] }, policyHiding(false))).toEqual(
      { planaHiddenApps: [] },
    );
  });

  it("keeps a locked hidden list whatever the user saved or tries to change", () => {
    expect(hiddenFor(policyHiding(true))).toEqual(["plana-mallar"]);
    expect(filterUnlockedClientSettingsPatch({ planaHiddenApps: [] }, policyHiding(true))).toEqual(
      {},
    );
  });
});

describe("parseWorkspaceMcpUiLink", () => {
  it("parses root app and child item ui:// resource URIs", () => {
    expect(parseWorkspaceMcpUiLink("ui://executor/plana-mallar/index.html")).toEqual({
      slug: "plana-mallar",
      itemId: null,
    });
    expect(
      parseWorkspaceMcpUiLink("ui://executor/plana-demo-dashboard/items/prop_sodra_hamnen"),
    ).toEqual({
      slug: "plana-demo-dashboard",
      itemId: "prop_sodra_hamnen",
    });
    expect(parseWorkspaceMcpUiLink("https://example.test/docs")).toBeNull();
  });
});

describe("fetchWorkspaceMcpApps", () => {
  it("keeps the latest refresh when an older one resolves after it", async () => {
    const answers: Array<(slug: string) => void> = [];
    const Effect = await import("effect/Effect");
    environment.listPagesRun.mockImplementation(() =>
      Effect.promise(
        () =>
          new Promise<WorkspaceMcpAppsPayload>((resolve) => {
            answers.push((slug) =>
              resolve({
                pages: [
                  {
                    slug,
                    label: slug,
                    section: "Appar",
                    icon: "app-window",
                    uri: `ui://executor/${slug}/index.html`,
                    mimeType: MCP_APP_MIME_TYPE,
                    uiUrl: `/api/workspace-mcp-apps/ui?slug=${slug}`,
                  },
                ],
                sidebarItemsBySlug: {},
                status: {
                  configured: true,
                  connected: true,
                  host: "executor.example.test",
                  discoveredSlugs: [slug],
                  lastFetchedAt: Date.now(),
                },
              }),
            );
          }),
      ),
    );

    const older = fetchWorkspaceMcpApps(true);
    const newer = fetchWorkspaceMcpApps(true);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!("plana-lagstiftning");
    await newer;
    answers[0]!("plana-mallar");
    await older;

    expect(getWorkspaceMcpAppsSnapshot().pages.map((page) => page.slug)).toEqual([
      "plana-lagstiftning",
    ]);
  });
});
