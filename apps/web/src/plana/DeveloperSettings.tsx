import { useAtom } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Switch } from "../components/ui/switch";
import { customerPreview, useChatViewMode } from "./inspection";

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
