import { describe, expect, it } from "vite-plus/test";

import { resolvePlanaAuthBaseUrl } from "./planaAuthClient";

describe("resolvePlanaAuthBaseUrl", () => {
  it("prefers the configured Plana auth URL", () => {
    expect(resolvePlanaAuthBaseUrl("https://dashboard.planasolutions.ai", "t3code://app")).toBe(
      "https://dashboard.planasolutions.ai",
    );
  });

  it("falls back to an HTTP(S) window origin when unconfigured", () => {
    expect(resolvePlanaAuthBaseUrl(null, "http://localhost:5733")).toBe("http://localhost:5733");
    expect(resolvePlanaAuthBaseUrl(null, "https://preview.planasolutions.ai")).toBe(
      "https://preview.planasolutions.ai",
    );
  });

  it("uses a valid HTTP placeholder for non-HTTP desktop origins", () => {
    expect(resolvePlanaAuthBaseUrl(null, "t3code://app")).toBe("https://plana-auth.invalid");
    expect(resolvePlanaAuthBaseUrl(null, "null")).toBe("https://plana-auth.invalid");
    expect(resolvePlanaAuthBaseUrl(null, undefined)).toBe("https://plana-auth.invalid");
  });
});
