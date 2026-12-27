import {
  isSettingsSectionVisible,
  isUiSurfaceVisible,
  type KeybindingCommand,
  type ManagedPolicyUi,
  type ResolvedKeybindingsConfig,
  type UiSurface,
} from "@t3tools/contracts";

import type { SettingsSearchItem } from "./components/settings/settingsSearch";

export interface UiSurfaces {
  readonly visible: (surface: UiSurface) => boolean;
  readonly settingsSectionVisible: (pathname: string) => boolean;
  readonly settingRowVisible: (row: SettingsSearchItem | undefined) => boolean;
}

function settingsSectionAvailable(
  ui: ManagedPolicyUi | undefined,
  pathname: string,
  hosted: boolean,
) {
  return pathname !== "/settings/connections" || !hosted || isUiSurfaceVisible(ui, "connect");
}

export function resolveUiSurfaces(ui: ManagedPolicyUi | undefined, hosted = false): UiSurfaces {
  return {
    visible: (surface) => isUiSurfaceVisible(ui, surface),
    settingsSectionVisible: (pathname) =>
      settingsSectionAvailable(ui, pathname, hosted) && isSettingsSectionVisible(ui, pathname),
    settingRowVisible: (row) => {
      if (row?.surface && !isUiSurfaceVisible(ui, row.surface)) return false;
      const key = row?.clientSetting ?? row?.serverSetting;
      return key === undefined || !ui?.hiddenSettings?.includes(key);
    },
  };
}

export const KEYBINDING_SURFACE_PREFIXES: ReadonlyArray<
  readonly [prefix: string, surface: UiSurface]
> = [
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
