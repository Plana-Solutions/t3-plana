import { useAtomValue } from "@effect/atom-react";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { settingsSectionAvailable } from "../uiSurfaces.logic";
import { APP_BASE_NAME } from "../branding";
import { withSettingsSection } from "../components/settings/managedPolicyEdit.logic";
import { settingsNavGroups, SETTINGS_SECTION_LABELS } from "../components/settings/settingsSearch";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  EnvironmentTheme,
  ProviderDriverKind,
  UiSurface,
  type ManagedProviderInstance,
  type RuntimeMode,
} from "@t3tools/contracts";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, msg } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { runtimeModeConfig, runtimeModeOptions } from "../components/chat/runtimeModeConfig";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { Toggle } from "../components/ui/toggle";
import { useCustomThemes } from "../hooks/useCustomThemes";
import { useClientSettings } from "../hooks/useSettings";
import { useEnvironmentThemeDefinitions } from "../hooks/useEnvironmentTheme";
import { serializeThemeFile, type ThemeDefinition } from "../themePalette";
import { formatFullTimestamp } from "../timestampFormat";
import { useCompanyPolicy } from "./CompanyPolicyEditing";
import {
  policyEntry,
  toggleAllowedDriver,
  withLimits,
  withPolicyEntry,
  withProviderInstance,
  withPublishedTheme,
  withUi,
  type ManagedSettingRef,
} from "./companyPolicy.logic";
import { ProjectTrash, usePlanaSidebar } from "./PlanaProjectSidebar";
import { globalManagedPolicyAtom } from "../state/server";
import { managedTelemetryOffMessage } from "../state/managedPolicy";
import { planaDataUse } from "./startingLook";
import { PlanaOrganizationMembers } from "./PlanaOrganizationMembers";

// A theme file carries its id, so its serialized form decodes straight into EnvironmentTheme.
const decodeEnvironmentTheme = Schema.decodeUnknownOption(Schema.fromJsonString(EnvironmentTheme));
const sectionPaths = settingsNavGroups(true, true).flatMap((group) => group.paths);
const UNSET = "__unset";
type OptionItem = { readonly value: string; readonly label: string };

function toPolicyEnvironmentTheme(theme: ThemeDefinition): EnvironmentTheme | null {
  return Option.getOrNull(decodeEnvironmentTheme(serializeThemeFile(theme)));
}

const SURFACE_LABELS = {
  git: {
    title: msg("Git and pull requests"),
    detail: msg("Branch, worktree and pull request controls."),
  },
  dev: {
    title: msg("Developer tools"),
    detail: msg("Terminal, side panels and developer commands."),
  },
  modelPicker: {
    title: msg("Model picker"),
    detail: msg("The model and effort picker in the composer."),
  },
  accessControls: {
    title: msg("Permission mode picker"),
    detail: msg("The composer's choice of how much agents may do unasked."),
  },
  workspaceDetails: {
    title: msg("Thread details"),
    detail: msg("The thread details card."),
  },
  projectFilter: {
    title: msg("Sidebar project filter"),
    detail: msg("The sidebar's project filter and the thread menu's filter entry."),
  },
  settledShelf: {
    title: msg("Settled threads shelf"),
    detail: msg("Settled threads stay searchable and can still be opened."),
  },
  connect: {
    title: msg("Connection management"),
    detail: msg("Connection setup and linked computers."),
  },
  t3Chat: {
    title: msg("Chat account linking"),
    detail: msg("The tab for linking an external chat account."),
  },
  mobileClients: {
    title: msg("Mobile clients"),
    detail: msg("The mobile clients tab in the account menu."),
  },
} satisfies Record<UiSurface, { readonly title: string; readonly detail: string }>;

function PolicySelect({
  value,
  ariaLabel,
  options,
  placeholder,
  triggerSize = "sm",
  triggerContent,
  onChange,
}: {
  readonly value: string | null;
  readonly ariaLabel: string;
  readonly options: ReadonlyArray<OptionItem>;
  readonly placeholder?: string;
  readonly triggerSize?: "sm" | "xs";
  readonly triggerContent?: ReactNode;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => next !== null && onChange(next)}>
      <SelectTrigger size={triggerSize} aria-label={ariaLabel}>
        {triggerContent ?? (
          <SelectValue>
            {(v: string | null) =>
              options.find((o) => o.value === v)?.label ?? placeholder ?? v ?? ""
            }
          </SelectValue>
        )}
      </SelectTrigger>
      <SelectPopup>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ProviderPinRow({
  driver,
  instance,
  onChange,
}: {
  readonly driver: string;
  readonly instance: ManagedProviderInstance;
  readonly onChange: (instance: ManagedProviderInstance | undefined) => void;
}) {
  const gt = useGT();
  const client = providerClients.get(ProviderDriverKind.make(driver));
  const name = client?.label ?? driver;
  const environment = instance.environment ?? [];
  const setEnv = (next: NonNullable<ManagedProviderInstance["environment"]>) => {
    const { environment: _old, ...rest } = instance;
    onChange(next.length === 0 ? rest : { ...rest, environment: next });
  };
  return (
    <SettingsRow
      title={name}
      description={
        instance.locked
          ? gt`Locked: users can't change these fields.`
          : gt`Defaults: fill only what users left empty.`
      }
      control={
        <div className="flex items-center gap-2">
          <Switch
            aria-label={gt`Lock ${{ provider: name }}`}
            checked={instance.locked}
            onCheckedChange={(locked) => onChange({ ...instance, locked: Boolean(locked) })}
          />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Unpin ${{ provider: name }}`}
            onClick={() => onChange(undefined)}
          >
            <Trash2Icon />
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2 pb-3">
        {environment.map((variable, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- rows only append or remove, and a name being typed must keep its input
          <div key={index} className="flex items-center gap-2">
            <Input
              size="sm"
              aria-label={gt`Variable name`}
              placeholder="NAME"
              value={variable.name}
              onChange={(e) =>
                setEnv(
                  environment.map((it, i) => (i === index ? { ...it, name: e.target.value } : it)),
                )
              }
            />
            <Input
              size="sm"
              aria-label={gt`Variable value`}
              placeholder={gt`Value`}
              value={variable.value}
              onChange={(e) =>
                setEnv(
                  environment.map((it, i) => (i === index ? { ...it, value: e.target.value } : it)),
                )
              }
            />
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Remove ${{ variable: variable.name }}`}
              onClick={() => setEnv(environment.filter((_, i) => i !== index))}
            >
              <Trash2Icon />
            </Button>
          </div>
        ))}
        <div>
          <Button
            size="xs"
            variant="outline"
            onClick={() => setEnv([...environment, { name: "", value: "" }])}
          >
            <PlusIcon />
            <T>Add variable</T>
          </Button>
        </div>
        {client !== undefined && "launchArgs" in client.settingsSchema.fields ? (
          <Textarea
            size="sm"
            aria-label={gt`Launch arguments for ${{ provider: name }}`}
            placeholder={gt`Launch arguments`}
            value={instance.launchArgs ?? ""}
            onChange={(e) => {
              const { launchArgs: _old, ...rest } = instance;
              onChange(
                e.target.value.trim() === "" ? rest : { ...rest, launchArgs: e.target.value },
              );
            }}
          />
        ) : null}
      </div>
    </SettingsRow>
  );
}

export function CompanyPolicyPage(): ReactNode {
  const { session, update } = useCompanyPolicy();
  const target = usePlanaSidebar();
  const policy = useAtomValue(globalManagedPolicyAtom);
  const gt = useGT();
  const messages = useMessages();
  const environmentThemes = useEnvironmentThemeDefinitions();
  const customThemes = useCustomThemes();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);

  const dataUse = (
    <SettingsSection hideTitle title={gt`Legal`}>
      <SettingsRow
        title={session === null ? gt`Data use` : gt`Current data use notice for members`}
        description={planaDataUse(messages, managedTelemetryOffMessage(policy, messages))}
      />
    </SettingsSection>
  );

  if (session === null) {
    return (
      <SettingsPageContainer>
        {dataUse}
        <PlanaOrganizationMembers />
        {target?.app && <ProjectTrash target={target} />}
        <p className="text-sm text-muted-foreground">
          <T>
            Organization admins manage their organization here after choosing Edit company policy at
            the top of Settings.
          </T>
        </p>
      </SettingsPageContainer>
    );
  }

  const { document } = session;
  const ui = document.ui ?? {};
  const hidden = ui.hidden ?? [];
  const hosted = isPlanaAuthConfigured();
  const availableSections = sectionPaths.filter((path) =>
    settingsSectionAvailable(ui, path, hosted),
  );
  const visibleSections = availableSections.filter(
    (path) => ui.settingsSections?.includes(path) ?? true,
  );
  const limits = document.limits ?? {};
  const allowedDrivers = limits.providers?.allowedDrivers;
  const allDrivers = providerClients.definitions.map((d) => d.driverKind);
  const instances: Readonly<Record<string, ManagedProviderInstance>> =
    limits.providers?.instances ?? {};
  const unpinned = providerClients.definitions.filter((d) => instances[d.driverKind] === undefined);

  const publishableThemes = [...customThemes, ...environmentThemes].filter(
    (c, i, list) =>
      list.findIndex((o) => o.id === c.id) === i && toPolicyEnvironmentTheme(c) !== null,
  );
  const currentTheme = policyEntry(document, { scope: "server", key: "defaultTheme" })?.value;
  const themeMap = new Map(
    [...environmentThemes, ...BUILT_IN_THEMES].map((item) => [item.id, item.label]),
  );
  if (typeof currentTheme === "string" && !themeMap.has(currentTheme)) {
    themeMap.set(currentTheme, currentTheme);
  }

  const textRow = (
    title: string,
    description: string,
    value: string,
    onChange: (next: string) => void,
    opts?: {
      readonly ariaLabel?: string;
      readonly placeholder?: string;
      readonly trimOnBlur?: boolean;
    },
  ) => (
    <SettingsRow
      title={title}
      description={description}
      control={
        <Input
          size="sm"
          aria-label={opts?.ariaLabel ?? title}
          placeholder={opts?.placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={
            opts?.trimOnBlur
              ? (e) => {
                  const trimmed = e.target.value.trim();
                  if (trimmed !== value) onChange(trimmed);
                }
              : undefined
          }
        />
      }
    />
  );

  const switchRow = (
    key: string,
    title: string,
    checked: boolean,
    onChange: (checked: boolean) => void,
    opts?: {
      readonly description?: string;
      readonly ariaLabel?: string;
      readonly disabled?: boolean;
    },
  ) => (
    <SettingsRow
      key={key}
      title={title}
      description={opts?.description}
      control={
        <Switch
          aria-label={opts?.ariaLabel ?? title}
          checked={checked}
          disabled={opts?.disabled}
          onCheckedChange={onChange}
        />
      }
    />
  );

  const lockableSelectRow = (
    setting: ManagedSettingRef,
    title: string,
    lockedDesc: string,
    unlockedDesc: string,
    lockAria: string,
    options: ReadonlyArray<OptionItem>,
  ) => {
    const entry = policyEntry(document, setting);
    const current = typeof entry?.value === "string" ? entry.value : null;
    return (
      <SettingsRow
        title={title}
        description={entry?.locked ? lockedDesc : unlockedDesc}
        control={
          <div className="flex items-center gap-2">
            <PolicySelect
              value={current ?? UNSET}
              ariaLabel={title}
              options={[{ value: UNSET, label: gt`Users choose` }, ...options]}
              onChange={(v) =>
                update((doc) =>
                  withPolicyEntry(
                    doc,
                    setting,
                    v === UNSET ? undefined : { value: v, locked: entry?.locked ?? false },
                  ),
                )
              }
            />
            {current !== null ? (
              <Toggle
                size="compact"
                variant="outline"
                aria-label={lockAria}
                pressed={entry?.locked === true}
                onPressedChange={(locked) =>
                  update((doc) => withPolicyEntry(doc, setting, { value: current, locked }))
                }
              >
                {gt({ context: "policy rule" })`Locked`}
              </Toggle>
            ) : null}
          </div>
        }
      />
    );
  };

  return (
    <SettingsPageContainer>
      {dataUse}
      <SettingsSection title={gt`Organization`}>
        {textRow(
          gt`Name`,
          gt`Shown on every setting the policy locks.`,
          document.organization,
          (organization) => update((doc) => ({ ...doc, organization })),
          { ariaLabel: gt`Organization name` },
        )}
        {textRow(
          gt`Support link`,
          gt`Where people go with questions about a locked setting.`,
          document.supportUrl ?? "",
          (supportUrl) =>
            update(({ supportUrl: _old, ...doc }) => (supportUrl ? { ...doc, supportUrl } : doc)),
          { placeholder: "https://", trimOnBlur: true },
        )}
      </SettingsSection>
      <SettingsSection title={gt`Look`}>
        {textRow(
          gt`App name`,
          gt`Shown in the window title and at the top of the sidebar.`,
          ui.appName ?? "",
          (appName) =>
            update((doc) => withUi(doc, { appName: appName.trim() ? appName : undefined })),
          { placeholder: APP_BASE_NAME },
        )}
        {textRow(
          gt`Logo`,
          gt`An https image used as the favicon and at the top of the sidebar.`,
          ui.logoUrl ?? "",
          (v) => update((doc) => withUi(doc, { logoUrl: v || undefined })),
          { ariaLabel: gt`Logo address`, placeholder: "https://", trimOnBlur: true },
        )}
        {textRow(
          gt`Dark mode logo`,
          gt`Optional https image used in dark mode instead of the main logo.`,
          ui.darkLogoUrl ?? "",
          (v) => update((doc) => withUi(doc, { darkLogoUrl: v || undefined })),
          { ariaLabel: gt`Dark mode logo address`, placeholder: "https://", trimOnBlur: true },
        )}
        {switchRow(
          "monochromeLogo",
          gt`Invert logo in dark mode`,
          ui.monochromeLogo === true,
          (checked) => update((doc) => withUi(doc, { monochromeLogo: checked ? true : undefined })),
          { description: gt`For a single dark monochrome logo when no dark mode logo is set.` },
        )}
        {lockableSelectRow(
          { scope: "server", key: "defaultTheme" },
          gt`Default theme`,
          gt`Locked: every client uses this theme.`,
          gt`The theme every client starts on. People can still pick their own.`,
          gt`Lock default theme`,
          [...themeMap].map(([value, label]) => ({ value, label })),
        )}
        {publishableThemes.length > 0 ? (
          <SettingsRow
            title={gt`Publish as company theme`}
            description={gt`Embed a theme from the Theme Editor into the company policy and lock it as the default.`}
            control={
              <PolicySelect
                value={null}
                ariaLabel={gt`Publish as company theme`}
                placeholder={gt`Choose a theme…`}
                options={publishableThemes.map((t) => ({ value: t.id, label: t.label }))}
                onChange={(id) => {
                  const sel = publishableThemes.find((t) => t.id === id);
                  const encoded = sel ? toPolicyEnvironmentTheme(sel) : null;
                  if (encoded) update((doc) => withPublishedTheme(doc, encoded));
                }}
              />
            }
          />
        ) : null}
        {lockableSelectRow(
          { scope: "client", key: "sidebarThreadSortOrder" },
          gt`Thread order`,
          gt`Locked: conversations in the sidebar always use this order.`,
          gt`How conversations are ordered in the sidebar. People can still pick their own.`,
          gt`Lock thread order`,
          [
            { value: "updated_at", label: gt`Recently updated` },
            { value: "created_at", label: gt`Recently created` },
          ],
        )}
      </SettingsSection>
      <SettingsSection
        title={gt`Hidden parts of the app`}
        description={gt`Hiding removes controls, shortcuts and command palette entries. Agents keep every capability.`}
      >
        {UiSurface.literals.map((surface) => {
          const title = messages(SURFACE_LABELS[surface].title);
          return switchRow(
            surface,
            title,
            hidden.includes(surface),
            (checked) =>
              update((doc) => {
                const rest = (doc.ui?.hidden ?? []).filter((item) => item !== surface);
                const next = checked ? [...rest, surface] : rest;
                return withUi(doc, { hidden: next.length === 0 ? undefined : next });
              }),
            {
              ariaLabel: gt`Hide ${{ part: title }}`,
              description: messages(SURFACE_LABELS[surface].detail),
            },
          );
        })}
      </SettingsSection>
      <SettingsSection
        title={gt`Visible settings sections`}
        description={gt`Choose which sections members can open. You can always see all sections while editing the policy.`}
      >
        {availableSections.map((path) => {
          const label = messages(SETTINGS_SECTION_LABELS[path]);
          const visible = visibleSections.includes(path);
          return switchRow(
            path,
            label,
            visible,
            (checked) => update((doc) => withSettingsSection(doc, sectionPaths, path, checked)),
            {
              ariaLabel: gt`Show ${{ section: label }}`,
              disabled:
                visible && (path === "/settings/organization" || visibleSections.length === 1),
            },
          );
        })}
      </SettingsSection>
      <SettingsSection title={gt`Limits`}>
        <SettingsRow
          title={gt`Highest permission mode`}
          description={gt`No thread runs with more access than this.`}
          control={
            <PolicySelect
              value={limits.maxRuntimeMode ?? UNSET}
              ariaLabel={gt`Highest permission mode`}
              options={[
                { value: UNSET, label: gt`No limit` },
                ...runtimeModeOptions.map((mode) => ({
                  value: mode,
                  label: messages(runtimeModeConfig[mode].label),
                })),
              ]}
              onChange={(value) =>
                update((doc) =>
                  withLimits(doc, {
                    maxRuntimeMode: value === UNSET ? undefined : (value as RuntimeMode),
                  }),
                )
              }
            />
          }
        />
        {(
          [
            ["telemetry", gt`Product analytics`, gt`Off stops usage data and relay tracing.`],
            [
              "connect",
              gt`Remote connections`,
              gt`Turning this off unlinks computers and disables chat sharing.`,
            ],
            [
              "webhookTasks",
              gt`Webhook tasks`,
              gt`Off stops scheduled tasks and workflows from taking webhooks.`,
            ],
          ] as const
        ).map(([key, title, description]) =>
          switchRow(
            key,
            title,
            limits[key] !== false,
            (checked) => update((doc) => withLimits(doc, { [key]: checked ? undefined : false })),
            { description },
          ),
        )}
      </SettingsSection>
      <SettingsSection
        title={gt`Allowed providers`}
        description={gt`Only enabled providers can run in this organization. Turn off providers you do not route through your gateway.`}
      >
        {providerClients.definitions.map((d) => {
          const allowed = allowedDrivers === undefined || allowedDrivers.includes(d.driverKind);
          return switchRow(
            d.driverKind,
            d.label,
            allowed,
            (checked) =>
              update((doc) => toggleAllowedDriver(doc, d.driverKind, checked, allDrivers)),
            {
              ariaLabel: gt`Allow ${{ provider: d.label }}`,
              disabled: allowed && allowedDrivers?.length === 1,
            },
          );
        })}
      </SettingsSection>
      <SettingsSection
        title={gt`Provider pins`}
        description={gt`Environment variables and launch arguments every instance of a provider gets, such as an AI gateway or Braintrust tracing. Every user can read them: keep keys out.`}
        headerAction={
          unpinned.length > 0 ? (
            <PolicySelect
              value={null}
              ariaLabel={gt`Pin a provider`}
              triggerSize="xs"
              triggerContent={
                <>
                  <PlusIcon />
                  <T>Pin a provider</T>
                </>
              }
              options={unpinned.map((d) => ({ value: d.driverKind, label: d.label }))}
              onChange={(driver) =>
                update((doc) => withProviderInstance(doc, driver, { locked: true }))
              }
            />
          ) : null
        }
      >
        {Object.keys(instances).length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
            <T>No provider is pinned.</T>
          </p>
        ) : (
          Object.entries(instances).map(([driver, instance]) => (
            <ProviderPinRow
              key={driver}
              driver={driver}
              instance={instance}
              onChange={(next) => update((doc) => withProviderInstance(doc, driver, next))}
            />
          ))
        )}
      </SettingsSection>
      <SettingsSection title={gt`History`}>
        {session.saved.auditEntries.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
            <T>Nothing has changed yet.</T>
          </p>
        ) : (
          session.saved.auditEntries.map((entry) => (
            <SettingsRow
              key={entry.id}
              title={entry.summary}
              description={`${entry.actor}, ${formatFullTimestamp(entry.createdAt, timestampFormat)}`}
            />
          ))
        )}
      </SettingsSection>
      <PlanaOrganizationMembers />
      {target?.app && <ProjectTrash target={target} />}
    </SettingsPageContainer>
  );
}
