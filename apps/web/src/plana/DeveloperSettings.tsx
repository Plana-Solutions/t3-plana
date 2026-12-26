import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import type { ReactNode } from "react";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";
import { Switch } from "../components/ui/switch";
import { clearExplicitClientSettingKeys } from "../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../state/environments";
import { globalManagedPolicyAtom } from "../state/server";
import { customerPreview, useChatViewMode } from "./inspection";

export function ChatActivitySettings({
  toolCallVisibilityRow,
}: {
  toolCallVisibilityRow: ReactNode;
}) {
  const environmentId = usePrimaryEnvironmentId();
  const view = useChatViewMode(environmentId);
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const zenActivityDefault = useAtomValue(
    globalManagedPolicyAtom,
    (policy) => policy?.clientSettings?.zenActivity?.value ?? DEFAULT_UNIFIED_SETTINGS.zenActivity,
  );
  return (
    <>
      <SettingsSection id="activity" title={gt`Activity`}>
        {view === "standard" ? toolCallVisibilityRow : null}
        {view !== "standard" || settings.toolCallVisibility === "zen" ? (
          <SettingsRow
            {...setting("zen-activity")}
            description={gt`Show a preview while the agent works. Turn this off to collapse activity into a row you can expand for details.`}
            resetAction={
              settings.zenActivity !== zenActivityDefault ? (
                <SettingResetButton
                  ariaLabel={gt`Reset live previews in Zen to default`}
                  onClick={() => {
                    updateSettings({ zenActivity: DEFAULT_UNIFIED_SETTINGS.zenActivity });
                    clearExplicitClientSettingKeys(["zenActivity"]);
                  }}
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.zenActivity === "preview"}
                onCheckedChange={(checked) =>
                  updateSettings({ zenActivity: checked ? "preview" : "collapsed" })
                }
                aria-label={gt`Show live previews in Zen`}
              />
            }
          />
        ) : null}
      </SettingsSection>

      {environmentId ? <DeveloperSettings environmentId={environmentId} /> : null}
    </>
  );
}

export function DeveloperSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const [preview, setPreview] = useAtom(customerPreview(environmentId));
  const mode = useChatViewMode(environmentId);
  if (mode !== "inspect" && mode !== "preview") return null;
  const title = gt`Preview customer experience`;
  return (
    <SettingsSection id="developer" title={gt`Developer`}>
      <SettingsRow
        title={title}
        description={gt`Hide tool inputs, outputs, timings, errors and reasoning summaries in your chats. Shared chats always use the customer view.`}
        control={<Switch aria-label={title} checked={preview} onCheckedChange={setPreview} />}
      />
    </SettingsSection>
  );
}
