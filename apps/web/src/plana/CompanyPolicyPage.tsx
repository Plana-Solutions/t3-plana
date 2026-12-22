import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { ProjectTrash, usePlanaSidebar } from "./PlanaProjectSidebar";
import { globalManagedPolicyAtom } from "../state/server";
import { managedTelemetryOffMessage } from "../state/managedPolicy";
import { planaDataUse } from "./startingLook";
import { PlanaOrganizationMembers } from "./PlanaOrganizationMembers";

export function CompanyPolicyPage() {
  const target = usePlanaSidebar();
  const policy = useAtomValue(globalManagedPolicyAtom);
  const gt = useGT();
  const messages = useMessages();
  return (
    <SettingsPageContainer>
      <SettingsSection hideTitle title={gt`Legal`}>
        <SettingsRow
          title={gt`Data use`}
          description={planaDataUse(messages, managedTelemetryOffMessage(policy, messages))}
        />
      </SettingsSection>
      <PlanaOrganizationMembers />
      {target?.app && <ProjectTrash target={target} />}
    </SettingsPageContainer>
  );
}
