import {
  isSettingsSectionVisible,
  isUiSurfaceVisible,
  type KeybindingCommand,
  type ManagedPolicyUi,
  type ResolvedKeybindingsConfig,
  type UiSurface,
} from "@t3tools/contracts";

import { isPlanaAuthConfigured } from "./auth/planaAuthConfig";
import type { SettingsSearchItemId } from "./components/settings/settingsSearch";
import { hiddenSettingRowIds } from "./plana/companyPolicy.logic";

export interface UiSurfaces {
  readonly visible: (surface: UiSurface) => boolean;
  readonly settingsSectionVisible: (pathname: string) => boolean;
  /** Whether a Settings row, by its search id, survives the policy's hidden settings. */
  readonly settingRowVisible: (rowId: string | undefined) => boolean;
}

export function settingsSectionAvailable(ui: ManagedPolicyUi | undefined, pathname: string) {
  return (
    pathname !== "/settings/connections" ||
    !isPlanaAuthConfigured() ||
    isUiSurfaceVisible(ui, "connect")
  );
}

export function resolveUiSurfaces(ui: ManagedPolicyUi | undefined): UiSurfaces {
  const hiddenRows = new Set(hiddenSettingRowIds(ui?.hiddenSettings ?? []));
  const hideRow = (id: SettingsSearchItemId) => hiddenRows.add(id);
  if (!isUiSurfaceVisible(ui, "mobileClients")) hideRow("mobile-app");
  if (!isUiSurfaceVisible(ui, "connect")) {
    hideRow("t3-connect");
    hideRow("connect-device-approval");
    hideRow("mcp-url");
    hideRow("publish-agent-activity");
    hideRow("hold-webhooks-while-offline");
    hideRow("guest-links");
    hideRow("linked-environments-beta");
  }
  return {
    visible: (surface) => isUiSurfaceVisible(ui, surface),
    settingsSectionVisible: (pathname) =>
      settingsSectionAvailable(ui, pathname) && isSettingsSectionVisible(ui, pathname),
    settingRowVisible: (rowId) => rowId === undefined || !hiddenRows.has(rowId),
  };
}

const KEYBINDING_SURFACE_PREFIXES: ReadonlyArray<readonly [prefix: string, surface: UiSurface]> = [
  ["terminal.", "dev"],
  ["rightPanel.", "dev"],
  ["threadPanel.", "workspaceDetails"],
  ["diff.", "dev"],
  ["preview.", "dev"],
  ["filePicker.", "dev"],
  ["projectSearch.", "dev"],
  ["usage.", "dev"],
  ["themeEditor.", "dev"],
  ["editor.", "dev"],
  ["script.", "dev"],
  ["thread.copyReference", "dev"],
  ["pullRequest.", "git"],
  ["composer.branch", "git"],
  ["composer.workspace", "git"],
  ["composer.previousWorktree", "git"],
  ["composer.host", "git"],
  ["composer.cycleHost", "git"],
  ["modelPicker.", "modelPicker"],
  ["composer.effort", "modelPicker"],
  ["composer.increaseEffort", "modelPicker"],
  ["composer.decreaseEffort", "modelPicker"],
  ["composer.mode", "accessControls"],
];

function keybindingCommandSurface(command: KeybindingCommand): UiSurface | undefined {
  return KEYBINDING_SURFACE_PREFIXES.find(([prefix]) => command.startsWith(prefix))?.[1];
}

/** Drops shortcuts whose command opens a hidden surface, so every shortcut handler skips them. */
export function withoutHiddenKeybindings(
  keybindings: ResolvedKeybindingsConfig,
  ui: ManagedPolicyUi | undefined,
): ResolvedKeybindingsConfig {
  if (!ui?.hidden?.length) return keybindings;
  return keybindings.filter((binding) => {
    const surface = keybindingCommandSurface(binding.command);
    return surface === undefined || isUiSurfaceVisible(ui, surface);
  });
}
