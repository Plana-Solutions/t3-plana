import type { ManagedPolicySummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { findToolCallVisibilityLock, resolveToolCallVisibility } from "./toolCallVisibility";

const policy = (locked: boolean): ManagedPolicySummary =>
  ({
    organization: "Example Corp",
    lockedSettings: [],
    clientSettings: { toolCallVisibility: { value: "hideAll", locked } },
  }) as unknown as ManagedPolicySummary;

describe("tool call visibility policy", () => {
  it("lets a lock override the device preference", () => {
    expect(resolveToolCallVisibility("showAll", policy(true))).toBe("hideAll");
  });

  it("keeps the device preference when the policy only suggests a default", () => {
    expect(resolveToolCallVisibility("showAll", policy(false))).toBe("showAll");
  });

  it("finds only a locking policy", () => {
    const locking = policy(true);
    expect(findToolCallVisibilityLock([undefined, policy(false), locking])).toBe(locking);
    expect(findToolCallVisibilityLock([undefined, policy(false)])).toBeUndefined();
  });
});
