import type { ManagedPolicyUi } from "@t3tools/contracts";
import { beforeEach, vi } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import { initializeI18n } from "../src/i18n/initializeI18n";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts. Moves Playwright's mouse off the page. */
    resetPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Presses the primary button where the mouse is, without releasing. */
    pointerDown: () => Promise<void>;
    /** Defined in vite.config.ts. Releases the primary button. */
    pointerUp: () => Promise<void>;
  }
}

// With no policy this fork shows the Plana shell, which hides dev, git and model surfaces and
// their shortcuts. Browser tests exercise those surfaces, so they get the default shell instead;
// a test that passes a policy still gets exactly that policy.
vi.mock("../src/uiSurfaces.logic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/uiSurfaces.logic")>();
  const orDefault = (ui: ManagedPolicyUi | undefined): ManagedPolicyUi =>
    ui ?? { shell: "default" };
  return {
    ...actual,
    resolveUiSurfaces: (ui: ManagedPolicyUi | undefined) => actual.resolveUiSurfaces(orDefault(ui)),
    withoutHiddenKeybindings: (
      keybindings: Parameters<typeof actual.withoutHiddenKeybindings>[0],
      ui: ManagedPolicyUi | undefined,
    ) => actual.withoutHiddenKeybindings(keybindings, orDefault(ui)),
  };
});

// Files in one browser session share an origin, so storage a previous file persisted (a collapsed
// sidebar folder, say) would seed this file's stores when they load. Setup runs before those imports.
localStorage.clear();
sessionStorage.clear();

// Playwright's mouse outlives each test and each file, so whatever the next test mounts
// under its last position starts hovered. Registered here rather than in render() so tests
// that mount without it are covered too. Before each test, not after: a timed-out test keeps
// running and can move the mouse after its own afterEach.
beforeEach(async () => {
  await commands.resetPointer();
});

// The app initializes GT at startup; components using its hooks need the same here.
initializeI18n();
