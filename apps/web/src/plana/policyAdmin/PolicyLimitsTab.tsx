import type { RuntimeMode } from "@t3tools/contracts";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import type { ReactNode } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import {
  RUNTIME_MODE_OPTIONS,
  type PolicyAdminDraft,
  type PolicyAdminScope,
} from "../planaPolicyAdmin.logic";

const LIMIT_SWITCHES: ReadonlyArray<
  readonly [
    key: "telemetryAllowed" | "connectAllowed" | "webhookTasksAllowed",
    label: string | Msg,
    description: string | Msg,
  ]
> = [
  [
    "telemetryAllowed",
    msg("Allow telemetry"),
    msg("Turning off disables product usage telemetry for managed hosts."),
  ],
  [
    "connectAllowed",
    msg("Allow T3 Connect"),
    msg("Turning off blocks T3 Connect relay tunnels for this org."),
  ],
  [
    "webhookTasksAllowed",
    msg("Allow webhook tasks"),
    msg("Controls whether scheduled tasks and workflows can expose webhooks."),
  ],
];

export function PolicyLimitsTab(props: {
  readonly scope: PolicyAdminScope;
  readonly draft: PolicyAdminDraft;
  readonly onDraftChange: (updater: (prev: PolicyAdminDraft) => PolicyAdminDraft) => void;
}): ReactNode {
  const gt = useGT();
  const m = useMessages();
  const { scope, draft } = props;
  const selectedModeOption = RUNTIME_MODE_OPTIONS.find((opt) => opt.value === draft.maxRuntimeMode);

  return (
    <SettingsSection title={gt`Server-Enforced Limits`}>
      <SettingsRow
        title={gt`Max runtime mode`}
        description={gt`Caps agent permission mode across every thread in this org.`}
        control={
          <Select
            disabled={scope === "defaults"}
            onValueChange={(value) =>
              props.onDraftChange((prev) => ({
                ...prev,
                maxRuntimeMode: (value ?? "") as RuntimeMode | "",
              }))
            }
            value={draft.maxRuntimeMode}
          >
            <SelectTrigger aria-label={gt`Max runtime mode`}>
              <SelectValue>
                {selectedModeOption ? m(selectedModeOption.label) : gt`No ceiling`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {RUNTIME_MODE_OPTIONS.map((opt) => (
                <SelectItem key={opt.value || "none"} value={opt.value}>
                  {m(opt.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      {LIMIT_SWITCHES.map(([key, label, desc]) => (
        <SettingsRow
          key={key}
          title={m(label)}
          description={m(desc)}
          control={
            <Switch
              checked={draft[key]}
              disabled={scope === "defaults"}
              onCheckedChange={(checked) =>
                props.onDraftChange((prev) => ({ ...prev, [key]: Boolean(checked) }))
              }
            />
          }
        />
      ))}
    </SettingsSection>
  );
}
