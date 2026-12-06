import type { ManagedPolicyTheme } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const policy = vi.hoisted(() => ({
  theme: null as unknown as import("effect/reactivity").Atom.Writable<
    ManagedPolicyTheme | null | undefined
  >,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  policy.theme = Atom.make<ManagedPolicyTheme | null | undefined>(undefined);
  return {
    themeServerEnvironmentThemesAtom: Atom.make([]),
    globalPolicyThemeAtom: policy.theme,
  } as never;
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { clearThemeHalves, setTheme, setThemeHalf } from "./useTheme";

const PLANA_THEME = {
  id: "plana",
  name: "Plana",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
} as const;

const store = new Map<string, string>();
const setItem = vi.fn((key: string, value: string) => store.set(key, value));

beforeEach(() => {
  store.clear();
  setItem.mockClear();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem,
      removeItem: (key: string) => store.delete(key),
    },
  });
});

afterEach(() => {
  appAtomRegistry.set(policy.theme, undefined);
  vi.unstubAllGlobals();
});

describe("locked policy theme", () => {
  it("refuses to choose a theme without writing localStorage", () => {
    appAtomRegistry.set(policy.theme, { value: PLANA_THEME, locked: true });

    expect(setTheme("light")).toBe(false);
    expect(setThemeHalf("dark", "nightfall")).toBe(false);
    expect(clearThemeHalves()).toBe(false);

    expect(setItem).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("saves the theme choice while the policy theme is unlocked", () => {
    appAtomRegistry.set(policy.theme, { value: PLANA_THEME, locked: false });

    expect(setTheme("light")).toBe(true);

    expect(setItem).toHaveBeenCalledWith("t3code:theme", "light");
  });
});
