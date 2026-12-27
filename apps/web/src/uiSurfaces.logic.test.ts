// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { STATIC_KEYBINDING_COMMANDS, UiSurface } from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { describe, expect, it } from "vite-plus/test";

import { settingRow } from "./components/settings/settingsSearch";
import { COMMAND_PALETTE_SURFACES } from "./components/CommandPalette.logic";
import { KEYBINDING_SURFACE_PREFIXES, resolveUiSurfaces } from "./uiSurfaces.logic";

const SRC_DIR = import.meta.dirname;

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
    expect(ui.settingRowVisible(settingRow("chat-width"))).toBe(false);
    expect(ui.settingRowVisible(settingRow("default-permissions"))).toBe(false);
    expect(ui.settingRowVisible(settingRow("language"))).toBe(true);
    expect(ui.settingRowVisible(settingRow(undefined))).toBe(true);
  });

  it("keeps hidden connection and mobile controls out of visible sections and search", () => {
    const hidden = resolveUiSurfaces({ hidden: ["connect", "mobileClients"] }, true);
    const restored = resolveUiSurfaces({ hidden: [] }, true);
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
      expect(hidden.settingRowVisible(settingRow(id))).toBe(false);
      expect(restored.settingRowVisible(settingRow(id))).toBe(true);
    }
    expect(hidden.settingRowVisible(settingRow("language"))).toBe(true);
    expect(
      resolveUiSurfaces({ hidden: ["connect"] }, false).settingsSectionVisible(
        "/settings/connections",
      ),
    ).toBe(true);
    expect(hidden.settingsSectionVisible("/settings/connections")).toBe(false);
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

describe("surface registries stay aligned with upstream ids", () => {
  it("matches every KEYBINDING_SURFACE_PREFIXES entry to at least one real KeybindingCommand", () => {
    const allCommands: ReadonlyArray<string> = [
      ...STATIC_KEYBINDING_COMMANDS,
      "script.run.example",
    ];
    const unmatched = KEYBINDING_SURFACE_PREFIXES.map(([prefix]) => prefix).filter(
      (prefix) => !allCommands.some((command) => command.startsWith(prefix)),
    );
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

    const unmatched = [...COMMAND_PALETTE_SURFACES.keys()].filter(
      (id) => !paletteSources.includes(`"${id}"`),
    );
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
});
