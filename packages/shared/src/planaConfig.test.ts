import { describe, expect, it } from "vite-plus/test";

import { directWebUiRedirectUrl, isDirectWebUiAllowed } from "./planaConfig.ts";

describe("planaConfig", () => {
  it("blocks direct web UI on provisioned sandboxes and redirects only to secure hosted apps", () => {
    expect(isDirectWebUiAllowed(undefined)).toBe(true);
    expect(isDirectWebUiAllowed("   ")).toBe(true);
    expect(isDirectWebUiAllowed("env-1234567890abcdef12345678")).toBe(false);
    expect(directWebUiRedirectUrl("https://dashboard.planasolutions.ai/")).toBe(
      "https://dashboard.planasolutions.ai",
    );
    expect(directWebUiRedirectUrl("http://insecure.example.com")).toBe(null);
  });
});
