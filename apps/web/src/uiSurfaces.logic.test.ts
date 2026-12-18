// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { STATIC_KEYBINDING_COMMANDS, UiSurface } from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveUiSurfaces, withoutHiddenKeybindings } from "./uiSurfaces.logic";

const SRC_DIR = import.meta.dirname;

function extractKeybindingSurfacePrefixes(): ReadonlyArray<readonly [string, string]> {
  const source = NodeFS.readFileSync(NodePath.join(SRC_DIR, "uiSurfaces.logic.ts"), "utf8");
  const block = source.match(/const KEYBINDING_SURFACE_PREFIXES[^=]*=\s*\[([\s\S]*?)\];/)?.[1];
  if (!block) {
    throw new Error("Could not find KEYBINDING_SURFACE_PREFIXES in uiSurfaces.logic.ts");
  }
  return [...block.matchAll(/\["([^"]+)",\s*"([^"]+)"\]/g)].map(
    (match) => [match[1]!, match[2]!] as const,
  );
}

function extractCommandPaletteSurfaces(): ReadonlyArray<readonly [string, string]> {
  const source = NodeFS.readFileSync(
    NodePath.join(SRC_DIR, "components", "CommandPalette.logic.ts"),
    "utf8",
  );
  const block = source.match(
    /const COMMAND_PALETTE_SURFACES[^=]*=\s*new Map\(\[([\s\S]*?)\]\);/,
  )?.[1];
  if (!block) {
    throw new Error("Could not find COMMAND_PALETTE_SURFACES in CommandPalette.logic.ts");
  }
  return [...block.matchAll(/\["([^"]+)",\s*"([^"]+)"\]/g)].map(
    (match) => [match[1]!, match[2]!] as const,
  );
}

describe("resolveUiSurfaces", () => {
  it("shows every surface when no policy is set", () => {
    const ui = resolveUiSurfaces(undefined);
    for (const surface of UiSurface.literals) {
      expect(ui.visible(surface)).toBe(true);
    }
  });

  it("hides nothing for the Plana shell alone; the policy lists what it hides", () => {
    const ui = resolveUiSurfaces({ shell: "plana" });
    for (const surface of UiSurface.literals) {
      expect(ui.visible(surface)).toBe(true);
    }
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(true);
  });

  it("hides the Settings rows of the settings a policy hides", () => {
    const ui = resolveUiSurfaces({ hiddenSettings: ["chatWidth", "defaultRuntimeMode"] });
    expect(ui.settingRowVisible("chat-width")).toBe(false);
    expect(ui.settingRowVisible("default-permissions")).toBe(false);
    expect(ui.settingRowVisible("language")).toBe(true);
    expect(ui.settingRowVisible(undefined)).toBe(true);
  });

  it("keeps hidden connection and mobile controls out of visible sections and search", () => {
    const hidden = resolveUiSurfaces({ hidden: ["connect", "mobileClients"] });
    const restored = resolveUiSurfaces({ hidden: [] });
    for (const id of [
      "t3-connect",
      "connect-device-approval",
      "mcp-url",
      "publish-agent-activity",
      "hold-webhooks-while-offline",
      "guest-links",
      "linked-environments-beta",
      "mobile-app",
    ]) {
      expect(hidden.settingRowVisible(id)).toBe(false);
      expect(restored.settingRowVisible(id)).toBe(true);
    }
    expect(hidden.settingRowVisible("language")).toBe(true);
    vi.stubEnv("VITE_PLANA_AUTH_URL", "");
    try {
      expect(hidden.settingsSectionVisible("/settings/connections")).toBe(true);
      vi.stubEnv("VITE_PLANA_AUTH_URL", "https://auth.example.com");
      expect(hidden.settingsSectionVisible("/settings/connections")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(hidden.settingsSectionVisible("/settings/access")).toBe(true);
    expect(restored.settingsSectionVisible("/settings/connections")).toBe(true);
  });

  it("hides only the listed surfaces and Settings pages", () => {
    const ui = resolveUiSurfaces({
      hidden: ["modelPicker"],
      settingsSections: ["/settings/appearance"],
    });
    expect(ui.visible("modelPicker")).toBe(false);
    expect(ui.visible("git")).toBe(true);
    expect(ui.visible("accessControls")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/appearance")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(false);
  });
});

describe("withoutHiddenKeybindings", () => {
  it("drops shortcuts belonging to hidden surfaces while keeping visible ones", () => {
    const bindings = [
      {
        command: "terminal.toggle",
        shortcut: {
          key: "j",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      },
      {
        command: "modelPicker.toggle",
        shortcut: {
          key: "m",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      },
      {
        command: "chat.new",
        shortcut: {
          key: "n",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      },
    ] as const;

    const filtered = withoutHiddenKeybindings(bindings, { hidden: ["dev"] });
    expect(filtered.map((binding) => binding.command)).toEqual(["modelPicker.toggle", "chat.new"]);
  });
});

describe("surface registries stay aligned with upstream ids", () => {
  it("matches every KEYBINDING_SURFACE_PREFIXES entry to at least one real KeybindingCommand", () => {
    const allCommands: ReadonlyArray<string> = [
      ...STATIC_KEYBINDING_COMMANDS,
      "script.run.example",
    ];
    const entries = extractKeybindingSurfacePrefixes();
    expect(entries.length).toBeGreaterThan(0);

    const unmatched = entries
      .filter(([prefix]) => !allCommands.some((command) => command.startsWith(prefix)))
      .map(([prefix]) => prefix);
    expect(unmatched).toEqual([]);
  });

  it("matches every COMMAND_PALETTE_SURFACES entry to a real CommandPalette item id", () => {
    const componentsDir = NodePath.join(SRC_DIR, "components");
    const paletteSources = NodeFS.readdirSync(componentsDir)
      .filter((name) => name.startsWith("CommandPalette") && !name.includes(".test."))
      .map((name) => {
        const content = NodeFS.readFileSync(NodePath.join(componentsDir, name), "utf8");
        if (name === "CommandPalette.logic.ts") {
          return content.slice(0, content.indexOf("const COMMAND_PALETTE_SURFACES"));
        }
        return content;
      })
      .join("\n");

    const entries = extractCommandPaletteSurfaces();
    expect(entries.length).toBeGreaterThan(0);

    const unmatched = entries
      .filter(([id]) => !paletteSources.includes(`"${id}"`))
      .map(([id]) => id);
    expect(unmatched).toEqual([]);
  });
});

describe("Plana STARTING_ORG_POLICY UI surfaces", () => {
  it("hides T3 Connect, T3 Chat, mobile clients, and non-Plana settings sections by default", () => {
    const surfaces = resolveUiSurfaces(STARTING_ORG_POLICY.ui);

    expect(surfaces.visible("connect")).toBe(false);
    expect(surfaces.visible("t3Chat")).toBe(false);
    expect(surfaces.visible("mobileClients")).toBe(false);

    expect(surfaces.settingsSectionVisible("/settings/connections")).toBe(false);
    expect(surfaces.settingsSectionVisible("/settings/about")).toBe(false);
    expect(surfaces.settingsSectionVisible("/settings/access")).toBe(false);
    expect(surfaces.settingsSectionVisible("/settings/worktrees")).toBe(false);
    expect(surfaces.settingsSectionVisible("/settings/labs")).toBe(false);

    expect(surfaces.settingsSectionVisible("/settings/general")).toBe(true);
    expect(surfaces.settingsSectionVisible("/settings/appearance")).toBe(true);
    expect(surfaces.settingsSectionVisible("/settings/keybindings")).toBe(true);
    expect(surfaces.settingsSectionVisible("/settings/tools")).toBe(true);
    expect(surfaces.settingsSectionVisible("/settings/organization")).toBe(true);
  });

  it("restores hidden surfaces and settings sections when removed from ui policy", () => {
    const { settingsSections: _omitted, ...restUi } = STARTING_ORG_POLICY.ui;
    const restoredUi = {
      ...restUi,
      hidden: STARTING_ORG_POLICY.ui.hidden.filter(
        (surface) => surface !== "connect" && surface !== "t3Chat" && surface !== "mobileClients",
      ),
    };
    const surfaces = resolveUiSurfaces(restoredUi);

    expect(surfaces.visible("connect")).toBe(true);
    expect(surfaces.visible("t3Chat")).toBe(true);
    expect(surfaces.visible("mobileClients")).toBe(true);
    expect(surfaces.settingsSectionVisible("/settings/connections")).toBe(true);
    expect(surfaces.settingsSectionVisible("/settings/about")).toBe(true);
  });
});
