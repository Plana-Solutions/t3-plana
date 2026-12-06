import { applyManagedClientSettings } from "@t3tools/client-runtime/policy";
import {
  DEFAULT_CLIENT_SETTINGS,
  isManagedClientSettingPath,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";

/** The tool-call visibility in effect: the device preference, overridden by org defaults and locks. */
export function resolveToolCallVisibility(
  stored: ToolCallVisibility | undefined,
  policy: ManagedPolicySummary | undefined,
): ToolCallVisibility {
  return applyManagedClientSettings({
    persisted: {
      ...DEFAULT_CLIENT_SETTINGS,
      ...(stored === undefined ? {} : { toolCallVisibility: stored }),
    },
    persistedKeys: stored === undefined ? new Set<string>() : new Set(["toolCallVisibility"]),
    policy,
    shell: policy?.ui?.shell ?? "plana",
  }).toolCallVisibility;
}

/** The first policy that locks tool-call visibility; the preference is device-wide, so one lock wins. */
export function findToolCallVisibilityLock(
  policies: ReadonlyArray<ManagedPolicySummary | undefined>,
): ManagedPolicySummary | undefined {
  return policies.find((policy) => isManagedClientSettingPath(policy, "toolCallVisibility"));
}
