import { orgPolicyProblem } from "@t3tools/client-runtime/org-policy";
import {
  ClientSettingsSchema,
  EnvironmentTheme,
  ManagedPolicyDocument,
  type AuditLogEntry,
  type ManagedPolicyLimits,
  type ManagedPolicySetting,
  type ManagedPolicyUi,
  type ManagedProviderInstance,
  type ProviderDriverKind,
  ServerSettings,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { SettingsSearchItemId } from "../components/settings/settingsSearch";
import { m } from "../i18n/messages";

type AdminTable<Fields> = { readonly [Key in keyof Fields]?: SettingsSearchItemId };

export const SERVER_SETTING_ADMIN = {
  responseStreamingMode: "response-streaming",
  enableProviderUpdateChecks: "provider-update-checks",
  continueThreadsAfterServerUpdate: "continue-threads-after-server-update",
  keepAwakeWhileAgentsWork: "keep-awake-while-agents-work",
  requireConnectDeviceApproval: "connect-device-approval",
  enableAgentBrowserAccess: "agent-browser-access",
  defaultAutoPull: "automatic-pull",
  defaultRuntimeMode: "default-permissions",
  enableAgentDeviceAccess: "agent-device-access",
  enableDeviceSupport: "device-hub",
  idleCompaction: "compact-idle-threads",
  snoozeLimitedThreads: "snooze-limited-threads",
  autoResumeLimitedThreads: "auto-resume-limited-threads",
  guestSharingEnabled: "guest-links",
  linkedEnvironmentsEnabled: "linked-environments-beta",
  workflowsEnabled: "workflows-beta",
  promptSuggestionsEnabled: "prompt-suggestions-beta",
  mcpGatewayEnabled: "mcp-gateway-beta",
  backgroundActivity: "background-activity",
  newWorktreesStartFromOrigin: "start-from-origin",
  branchNamingMode: "worktree-branch-naming",
  removeAgentCreditsOnMerge: "remove-agent-credits-on-merge",
  reviewGuidesEnabled: "review-guides",
} satisfies AdminTable<typeof ServerSettings.fields>;

export const CLIENT_SETTING_ADMIN = {
  notificationMode: "thread-notifications",
  chatWidth: "chat-width",
  confirmThreadArchive: "archive-confirmation",
  confirmThreadDelete: "delete-confirmation",
  fontFamilySans: "interface-font",
  sendShortcut: "send-shortcut",
  followUpBehavior: "follow-up-behavior",
  proactivePanelsEnabled: "proactive-panels",
  showSkillsInSlashMenu: "skills-in-slash-menu",
  toolCallVisibility: "tool-call-visibility",
  zenActivity: "zen-activity",
  sidebarRowLayout: "sidebar-row-layout",
  timestampFormat: "time-format",
  language: "language",
} satisfies AdminTable<typeof ClientSettingsSchema.fields>;

export function clientSettingPathsForRow(rowId: string | undefined): ReadonlyArray<string> {
  if (rowId === undefined) return [];
  return Object.entries(CLIENT_SETTING_ADMIN)
    .filter(([, id]) => id === rowId)
    .map(([key]) => key);
}

/** The Settings rows a policy's `ui.hiddenSettings` hides. */
export function hiddenSettingRowIds(hiddenSettings: ReadonlyArray<string>): ReadonlySet<string> {
  const byKey: Readonly<Record<string, SettingsSearchItemId>> = {
    ...SERVER_SETTING_ADMIN,
    ...CLIENT_SETTING_ADMIN,
  };
  return new Set(hiddenSettings.flatMap((key) => (byKey[key] ? [byKey[key]] : [])));
}

export interface ManagedSettingRef {
  readonly scope: "server" | "client";
  readonly key: string;
}

export const policyField = (scope: ManagedSettingRef["scope"]) =>
  scope === "server" ? ("settings" as const) : ("clientSettings" as const);

export const policyEntry = (document: ManagedPolicyDocument, ref: ManagedSettingRef) =>
  document[policyField(ref.scope)]?.[ref.key];

/** Sets one setting's entry, or removes it with `undefined` so users choose for themselves. */
export function withPolicyEntry(
  document: ManagedPolicyDocument,
  ref: ManagedSettingRef,
  entry: ManagedPolicySetting | undefined,
): ManagedPolicyDocument {
  const field = policyField(ref.scope);
  const rest = Object.fromEntries(
    Object.entries(document[field] ?? {}).filter(
      ([path]) => path !== ref.key && !path.startsWith(`${ref.key}.`),
    ),
  );
  const next = entry === undefined ? rest : { ...rest, [ref.key]: entry };
  const { [field]: _old, ...others } = document;
  return Object.keys(next).length === 0 ? others : { ...others, [field]: next };
}

export type FieldPatch<A> = { readonly [K in keyof A]?: A[K] | undefined };
export type RemoteAuditRow = AuditLogEntry;

export interface ControlPlaneConnection {
  readonly apiUrl: string;
  readonly orgId: string;
  readonly getBearerToken: () => Promise<string | null>;
}

export interface CompanyPolicyState {
  readonly document: ManagedPolicyDocument;
  readonly etag: string;
  readonly version: number;
  readonly auditEntries: ReadonlyArray<RemoteAuditRow>;
}

function patchSection<K extends "ui" | "limits">(
  document: ManagedPolicyDocument,
  key: K,
  patch: FieldPatch<NonNullable<ManagedPolicyDocument[K]>>,
): ManagedPolicyDocument {
  const entries = Object.entries({ ...document[key], ...patch }).filter(
    ([, value]) => value !== undefined,
  );
  const next = { ...document };
  if (entries.length === 0) {
    delete next[key];
    return next;
  }
  return { ...next, [key]: Object.fromEntries(entries) as NonNullable<ManagedPolicyDocument[K]> };
}

export const withUi = (document: ManagedPolicyDocument, patch: FieldPatch<ManagedPolicyUi>) =>
  patchSection(document, "ui", patch);

export const withLimits = (
  document: ManagedPolicyDocument,
  patch: FieldPatch<ManagedPolicyLimits>,
) => patchSection(document, "limits", patch);

const withProviders = (
  document: ManagedPolicyDocument,
  patch: FieldPatch<NonNullable<ManagedPolicyLimits["providers"]>>,
) => {
  const entries = Object.entries({ ...document.limits?.providers, ...patch }).filter(
    ([, value]) => value !== undefined,
  );
  return withLimits(document, {
    providers: entries.length === 0 ? undefined : Object.fromEntries(entries),
  });
};

/**
 * Toggles `driver` in `limits.providers.allowedDrivers`. Never removes the last allowed driver,
 * and clears `allowedDrivers` when every known driver is on.
 */
export function toggleAllowedDriver(
  document: ManagedPolicyDocument,
  driver: ProviderDriverKind,
  allowed: boolean,
  allDrivers: ReadonlyArray<ProviderDriverKind>,
): ManagedPolicyDocument {
  const current = document.limits?.providers?.allowedDrivers;
  if (allowed) {
    if (current === undefined) return document;
    const next = current.includes(driver) ? current : ([...current, driver] as const);
    const nextSet = new Set<ProviderDriverKind>(next);
    return withProviders(document, {
      allowedDrivers:
        allDrivers.length > 0 && allDrivers.every((candidate) => nextSet.has(candidate))
          ? undefined
          : [next[0], ...next.slice(1)],
    });
  }
  const remaining = (current ?? allDrivers).filter((candidate) => candidate !== driver);
  return remaining[0] === undefined
    ? document
    : withProviders(document, { allowedDrivers: [remaining[0], ...remaining.slice(1)] });
}

/** Upserts `theme` into `document.themes` (by id) and locks `defaultTheme` to it. */
export function withPublishedTheme(
  document: ManagedPolicyDocument,
  theme: EnvironmentTheme,
): ManagedPolicyDocument {
  return {
    ...document,
    themes: [...(document.themes ?? []).filter((item) => item.id !== theme.id), theme],
    settings: { ...document.settings, defaultTheme: { value: theme.id, locked: true } },
  };
}

/** Pins `driver` to `instance`, or unpins it with `undefined`. */
export function withProviderInstance(
  document: ManagedPolicyDocument,
  driver: string,
  instance: ManagedProviderInstance | undefined,
): ManagedPolicyDocument {
  const { [driver]: _removed, ...others }: Readonly<Record<string, ManagedProviderInstance>> =
    document.limits?.providers?.instances ?? {};
  const instances = instance === undefined ? others : { ...others, [driver]: instance };
  return withProviders(document, {
    instances: Object.keys(instances).length === 0 ? undefined : instances,
  });
}

const decodeDocumentStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

/** Why the policy service would refuse `document`, checked with the same validators. */
export function policyDocumentProblem(document: ManagedPolicyDocument): string | undefined {
  if (Exit.isFailure(decodeDocumentStrictExit(document))) {
    return m(msg("The policy has a value that is not valid."));
  }
  return orgPolicyProblem(document);
}
