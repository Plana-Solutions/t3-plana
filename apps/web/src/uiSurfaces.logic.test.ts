import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { describe, expect, it } from "vite-plus/test";

import { visibleT3ConnectAccountPages } from "./components/clerk/T3ConnectAccountPages";
import { resolveUiSurfaces } from "./uiSurfaces.logic";

describe("Plana STARTING_ORG_POLICY UI surfaces", () => {
  it("hides T3 Connect, T3 Chat, mobile clients, and non-Plana settings sections by default", () => {
    const surfaces = resolveUiSurfaces(STARTING_ORG_POLICY.ui);

    expect(surfaces.visible("connect")).toBe(false);
    expect(surfaces.visible("t3Chat")).toBe(false);
    expect(surfaces.visible("mobileClients")).toBe(false);
    expect(visibleT3ConnectAccountPages(STARTING_ORG_POLICY.ui)).toEqual([]);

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

  it("restores hidden account pages and settings sections when removed from ui policy", () => {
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
    expect(visibleT3ConnectAccountPages(restoredUi).map((page) => page.url)).toEqual([
      "mobile-clients",
      "t3-connect",
      "t3-chat",
    ]);
    expect(surfaces.settingsSectionVisible("/settings/connections")).toBe(true);
    expect(surfaces.settingsSectionVisible("/settings/about")).toBe(true);
  });
});
