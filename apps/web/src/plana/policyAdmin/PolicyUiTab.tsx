import {
  DEFAULT_CLIENT_SETTINGS,
  PLANA_DEFAULT_CLIENT_SETTINGS,
  PLANA_DEFAULT_HIDDEN_SURFACES,
  type ClientSettingsPatch,
  type UiShell,
  type UiSurface,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { LockIcon, LockOpenIcon, RotateCcwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import type { ThemeDefinition } from "../../themePalette";
import {
  ALL_UI_SURFACES,
  MANAGED_CLIENT_SETTING_FIELDS,
  policyThemeFromCustomTheme,
  type PolicyAdminDraft,
  type PolicyAdminScope,
} from "../planaPolicyAdmin.logic";

// Theme ids cannot contain "_", so this never collides with one.
const NO_THEME = "__none";

export function PolicyUiTab(props: {
  readonly scope: PolicyAdminScope;
  readonly draft: PolicyAdminDraft;
  readonly userOverrides: ClientSettingsPatch;
  readonly previewUserId: string;
  readonly customThemes: ReadonlyArray<ThemeDefinition>;
  readonly onDraftChange: (updater: (prev: PolicyAdminDraft) => PolicyAdminDraft) => void;
  readonly onUserOverridesChange: (
    updater: (prev: ClientSettingsPatch) => ClientSettingsPatch,
  ) => void;
}): ReactNode {
  const gt = useGT();
  const m = useMessages();
  const { scope, draft, userOverrides, previewUserId, customThemes } = props;
  const libraryTheme = customThemes.find((theme) => theme.id === draft.theme?.value.id);
  const effectiveShell: UiShell = scope === "defaults" ? "plana" : draft.shell;

  const toggleSurfaceHidden = (surface: UiSurface) => {
    props.onDraftChange((prev) => ({
      ...prev,
      hidden: prev.hidden.includes(surface)
        ? prev.hidden.filter((item) => item !== surface)
        : [...prev.hidden, surface],
    }));
  };

  const updateOrgClientSetting = (key: string, value: unknown, locked: boolean) => {
    props.onDraftChange((prev) => ({
      ...prev,
      clientSettings: {
        ...prev.clientSettings,
        [key]: { value, locked },
      },
    }));
  };

  const clearOrgClientSetting = (key: string) => {
    props.onDraftChange((prev) => {
      const next = { ...prev.clientSettings };
      delete next[key];
      return { ...prev, clientSettings: next };
    });
  };

  return (
    <>
      {scope !== "user" ? (
        <SettingsSection title={gt`Organization & Shell`}>
          <SettingsRow
            title={gt`App shell`}
            description={gt`Controls the shell and hidden developer surfaces for this organization.`}
            control={
              <div className="w-44 shrink-0">
                <Select
                  disabled={scope === "defaults"}
                  onValueChange={(value) => {
                    if (value === "plana" || value === "default") {
                      props.onDraftChange((prev) => ({ ...prev, shell: value }));
                    }
                  }}
                  value={effectiveShell}
                >
                  <SelectTrigger aria-label={gt`App shell`}>
                    <SelectValue>
                      {effectiveShell === "plana" ? gt`Plana` : gt`Default T3 Code`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="plana">
                      <T>Plana</T>
                    </SelectItem>
                    <SelectItem value="default">
                      <T>Default T3 Code</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            }
          />

          <div className="grid gap-2 px-3 py-3 sm:grid-cols-2 sm:px-4">
            <Input
              aria-label={gt`Organization name`}
              disabled={scope === "defaults"}
              onChange={(event) =>
                props.onDraftChange((prev) => ({ ...prev, organization: event.target.value }))
              }
              placeholder={gt`Organization name`}
              value={draft.organization}
            />
            <Input
              aria-label={gt`Support URL`}
              disabled={scope === "defaults"}
              onChange={(event) =>
                props.onDraftChange((prev) => ({ ...prev, supportUrl: event.target.value }))
              }
              placeholder={gt`Support URL (optional)`}
              value={draft.supportUrl}
            />
          </div>

          <div className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground sm:px-4">
            <T>Hidden UI surfaces (removes controls, palette items, and shortcuts)</T>
          </div>
          {ALL_UI_SURFACES.map((surface) => {
            const hidden =
              scope === "defaults"
                ? PLANA_DEFAULT_HIDDEN_SURFACES.includes(surface.id)
                : draft.hidden.includes(surface.id);
            return (
              <SettingsRow
                key={surface.id}
                title={m(surface.label)}
                description={<span className="font-mono">ui.hidden: {surface.id}</span>}
                control={
                  <Switch
                    checked={hidden}
                    disabled={scope === "defaults"}
                    onCheckedChange={() => toggleSurfaceHidden(surface.id)}
                  />
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}

      {scope === "org" ? (
        <SettingsSection title={gt`Theme`}>
          <SettingsRow
            title={gt`Organization theme`}
            description={gt`Build or import the theme in Settings → Appearance, then pick it here. Publishing copies its colors into the policy.`}
            control={
              <div className="w-44 shrink-0">
                <Select
                  onValueChange={(value) => {
                    const picked = customThemes.find((theme) => theme.id === value);
                    props.onDraftChange((prev) => ({
                      ...prev,
                      theme: picked
                        ? policyThemeFromCustomTheme(picked, prev.theme?.locked ?? false)
                        : undefined,
                    }));
                  }}
                  value={draft.theme?.value.id ?? NO_THEME}
                >
                  <SelectTrigger aria-label={gt`Organization theme`}>
                    <SelectValue>{draft.theme?.value.name ?? gt`None`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={NO_THEME}>
                      <T>None</T>
                    </SelectItem>
                    {draft.theme &&
                    !customThemes.some((theme) => theme.id === draft.theme?.value.id) ? (
                      <SelectItem value={draft.theme.value.id}>{draft.theme.value.name}</SelectItem>
                    ) : null}
                    {customThemes.map((theme) => (
                      <SelectItem key={theme.id} value={theme.id}>
                        {theme.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            }
          />
          {draft.theme ? (
            <SettingsRow
              title={gt`Lock theme`}
              description={gt`Off: applied once as a default. On: users cannot pick another theme.`}
              control={
                <div className="flex items-center gap-2">
                  {libraryTheme ? (
                    <Button
                      onClick={() =>
                        props.onDraftChange((prev) => ({
                          ...prev,
                          theme: policyThemeFromCustomTheme(
                            libraryTheme,
                            prev.theme?.locked ?? false,
                          ),
                        }))
                      }
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <T>Use latest colors</T>
                    </Button>
                  ) : null}
                  <Switch
                    checked={draft.theme.locked}
                    onCheckedChange={(checked) =>
                      props.onDraftChange((prev) =>
                        prev.theme
                          ? { ...prev, theme: { ...prev.theme, locked: Boolean(checked) } }
                          : prev,
                      )
                    }
                  />
                </div>
              }
            />
          ) : null}
        </SettingsSection>
      ) : null}

      <SettingsSection
        title={
          scope === "user"
            ? gt`User overrides (${{ userId: previewUserId }})`
            : gt`Managed Client Settings`
        }
      >
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {scope === "user" ? (
            <T>
              Stored for this user. Clients do not apply user overrides yet; only the org policy
              reaches devices.
            </T>
          ) : (
            <T>
              Set org defaults (unlocked) or enforce locked values on Web and Desktop. Mobile
              enforces tool call visibility only.
            </T>
          )}
        </p>

        {MANAGED_CLIENT_SETTING_FIELDS.map((field) => {
          const fieldLabel = m(field.label);
          const orgEntry = draft.clientSettings[field.key];
          const userValue = (userOverrides as Record<string, unknown>)[field.key];
          const defaultValue =
            (PLANA_DEFAULT_CLIENT_SETTINGS as Record<string, unknown>)[field.key] ??
            (DEFAULT_CLIENT_SETTINGS as Record<string, unknown>)[field.key];
          const currentValue =
            scope === "defaults"
              ? defaultValue
              : scope === "user"
                ? (userValue ?? orgEntry?.value ?? defaultValue)
                : (orgEntry?.value ?? defaultValue);
          const isLockedByOrg = orgEntry?.locked === true;
          const selectedOption = field.options?.find((opt) => opt.value === String(currentValue));

          return (
            <SettingsRow
              key={field.key}
              title={
                <span className="flex flex-wrap items-center gap-2">
                  <span>{fieldLabel}</span>
                  {orgEntry ? (
                    <Badge size="sm" variant={orgEntry.locked ? "warning" : "info"}>
                      {orgEntry.locked ? <T>Locked by org</T> : <T>Org default</T>}
                    </Badge>
                  ) : (
                    <Badge size="sm" variant="secondary">
                      <T>Inherited</T>
                    </Badge>
                  )}
                </span>
              }
              description={m(field.description)}
              control={
                <div className="flex items-center gap-2">
                  {field.control === "boolean" ? (
                    <Switch
                      checked={Boolean(currentValue)}
                      disabled={scope === "defaults" || (scope === "user" && isLockedByOrg)}
                      onCheckedChange={(checked) => {
                        if (scope === "user") {
                          props.onUserOverridesChange((prev) => ({
                            ...prev,
                            [field.key]: Boolean(checked),
                          }));
                        } else {
                          updateOrgClientSetting(
                            field.key,
                            Boolean(checked),
                            orgEntry?.locked ?? false,
                          );
                        }
                      }}
                    />
                  ) : (
                    <Select
                      disabled={scope === "defaults" || (scope === "user" && isLockedByOrg)}
                      onValueChange={(value) => {
                        if (!value) return;
                        if (scope === "user") {
                          props.onUserOverridesChange((prev) => ({
                            ...prev,
                            [field.key]: value,
                          }));
                        } else {
                          updateOrgClientSetting(field.key, value, orgEntry?.locked ?? false);
                        }
                      }}
                      value={String(currentValue)}
                    >
                      <SelectTrigger aria-label={fieldLabel}>
                        <SelectValue>
                          {selectedOption ? m(selectedOption.label) : gt`Inherit`}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {field.options?.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {m(opt.label)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  )}

                  {scope === "org" && orgEntry ? (
                    <>
                      <Button
                        onClick={() =>
                          updateOrgClientSetting(field.key, orgEntry.value, !orgEntry.locked)
                        }
                        size="xs"
                        type="button"
                        variant={orgEntry.locked ? "secondary" : "outline"}
                      >
                        {orgEntry.locked ? (
                          <LockIcon className="size-3" />
                        ) : (
                          <LockOpenIcon className="size-3" />
                        )}
                        {orgEntry.locked ? <T>Locked</T> : <T>Default</T>}
                      </Button>
                      <Button
                        aria-label={gt`Reset ${{ field: fieldLabel }}`}
                        onClick={() => clearOrgClientSetting(field.key)}
                        size="icon-xs"
                        type="button"
                        variant="ghost"
                      >
                        <RotateCcwIcon className="size-3" />
                      </Button>
                    </>
                  ) : null}

                  {scope === "user" && userValue !== undefined ? (
                    <Button
                      aria-label={gt`Reset ${{ field: fieldLabel }}`}
                      onClick={() =>
                        props.onUserOverridesChange((prev) => {
                          const next = { ...prev } as Record<string, unknown>;
                          delete next[field.key];
                          return next as ClientSettingsPatch;
                        })
                      }
                      size="icon-xs"
                      type="button"
                      variant="ghost"
                    >
                      <RotateCcwIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              }
            />
          );
        })}
      </SettingsSection>
    </>
  );
}
