import { describe, expect, it } from "vite-plus/test";

import { isAuthPagePath, sanitizeReturnTo, signInUrl } from "./signInRedirect";

describe("signInRedirect", () => {
  it.each([
    "https://evil.test",
    "//evil.test",
    "///evil.test",
    "//[",
    "//:80",
    "/\\[",
    "/\\evil.test",
    "/\t/evil.test",
    "/\n/evil.test",
    "/\r\n/evil.test",
    "settings",
    undefined,
    3,
  ])("falls back to the home page for an unsafe return path: %s", (value) => {
    expect(sanitizeReturnTo(value)).toBe("/");
  });

  it("keeps same-origin paths with their query and hash", () => {
    expect(sanitizeReturnTo("/settings/organization?tab=1#x")).toBe(
      "/settings/organization?tab=1#x",
    );
  });

  it("builds the sign-in URL with the return path only when it is not home", () => {
    expect(signInUrl("/")).toBe("/sign-in");
    expect(signInUrl("/a?b=1")).toBe("/sign-in?redirect=%2Fa%3Fb%3D1");
    expect(signInUrl("//evil.test")).toBe("/sign-in");
  });

  it("recognises the pages that must stay reachable signed out", () => {
    expect(isAuthPagePath("/sign-in")).toBe(true);
    expect(isAuthPagePath("/set-password")).toBe(true);
    expect(isAuthPagePath("/settings/general")).toBe(false);
  });
});
