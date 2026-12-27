import { msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import type { ManagedPolicySummary } from "@t3tools/contracts";
import { EXECUTOR_MCP_SERVER } from "@t3tools/shared/planaExecutor";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { PLANA_ENVIRONMENT_THEME } from "@t3tools/shared/planaTheme";

import { resolvePolicyApiUrl } from "./policyApiUrl";

const PLANA_DATA_USE = msg(
  "Depending on your organization’s settings, usage data, prompts and agent responses may be recorded. Ask your administrator about privacy.",
);

export function planaDataUse(messages: MessageResolver, telemetryOff: string | undefined) {
  return telemetryOff === undefined
    ? messages(PLANA_DATA_USE)
    : messages(msg`${{ telemetryOff }} Ask your administrator about privacy.`);
}

const { organization, settings, clientSettings, ui } = STARTING_ORG_POLICY;
const defaultTheme = settings.defaultTheme.value;

/**
 * What a Plana build shows until an environment connects, such as before sign-in: the policy each
 * new organization starts with, and the shared `"plana"` theme. A connected environment's own
 * policy and themes replace it. Null in builds without a policy service.
 */
export const STARTING_LOOK =
  resolvePolicyApiUrl() === null
    ? null
    : {
        policy: {
          organization,
          lockedSettings: [],
          clientSettings,
          ui,
        } satisfies ManagedPolicySummary,
        defaultTheme,
        environmentThemes: [PLANA_ENVIRONMENT_THEME],
      };

export const isHostedExecutorPages = (
  settings: { readonly mcpAppPages: { readonly server: string } } | null,
) =>
  STARTING_LOOK !== null &&
  (settings === null || settings.mcpAppPages.server === EXECUTOR_MCP_SERVER);

// A hosted sandbox can connect before its first policy read succeeds. Keep the
// dashboard controls hidden during that gap without imposing any server limits.
export function dashboardUi(policy: ManagedPolicySummary | undefined) {
  return policy === undefined && isPlanaAuthConfigured() ? STARTING_LOOK?.policy.ui : policy?.ui;
}
