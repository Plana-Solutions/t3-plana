import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("needs the Plana auth URL and a relay URL", () => {
    vi.stubEnv("VITE_PLANA_AUTH_URL", "https://dashboard.example.test");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    expect(hasCloudPublicConfig()).toBe(true);

    vi.stubEnv("VITE_PLANA_AUTH_URL", "");
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_PLANA_AUTH_URL", "https://dashboard.example.test");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("stays off in the desktop app, which has no first-party session cookie", () => {
    vi.stubEnv("VITE_PLANA_AUTH_URL", "https://dashboard.example.test");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

    expect(hasCloudPublicConfig()).toBe(false);
  });
});
