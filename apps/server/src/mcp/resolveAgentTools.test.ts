import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  McpServerName,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("withholds the host Executor even when a stopped worktree has a thread override", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        executor: {
          enabled: true,
          transport: { type: "http", url: "https://shared.example/mcp", headers: [] },
        },
      },
    } satisfies ServerSettings;
    const overrides = { mcpServers: { executor: true } };
    expect(
      listAgentTools({ settings, projectId, overrides, providers: [], localExecutor: null })
        .mcpServers,
    ).toEqual([]);
    expect(resolveAgentTools(settings, projectId, overrides, null).servers).toEqual([]);
    expect(resolveAgentTools(settings, projectId).servers).toHaveLength(1);
  });

  it("shows a local-only Executor with the thread switch and no credentials", () => {
    const listed = listAgentTools({
      settings: DEFAULT_SERVER_SETTINGS,
      projectId,
      overrides: { mcpServers: { executor: false } },
      providers: [],
      localExecutor: {
        name: McpServerName.make("executor"),
        transport: {
          type: "http",
          url: "http://127.0.0.1:41234/mcp",
          headers: [{ name: "Authorization", value: "Bearer private", sensitive: true }],
        },
      },
    });
    expect(listed.mcpServers).toEqual([
      {
        name: "executor",
        summary: "http://127.0.0.1:41234/mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: false,
      },
    ]);
  });

  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});
