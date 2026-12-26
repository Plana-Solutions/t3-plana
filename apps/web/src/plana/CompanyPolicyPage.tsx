import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { Button } from "../components/ui/button";
import { appPageLinkProps } from "../mcpAppPages/McpAppPagesSidebarGroup";
import { useEnvironmentScope } from "../state/session";
import { planaCatalog } from "./projectSidebarState";
import { isReadOnlyPageTool } from "./projectSidebar.logic";
import { globalManagedPolicyAtom } from "../state/server";
import { managedTelemetryOffMessage } from "../state/managedPolicy";
import { planaDataUse } from "./startingLook";
import { PlanaOrganizationMembers } from "./PlanaOrganizationMembers";

export function CompanyPolicyPage() {
  const target = useAtomValue(planaCatalog);
  const canOperate = useEnvironmentScope(
    target?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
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
      {canOperate && target?.app?.overviewTool && (
        <SettingsSection hideTitle title={gt`Trash`}>
          <SettingsRow
            title={gt`Trash`}
            control={
              <Button
                size="sm"
                variant="outline"
                render={
                  <Link
                    {...appPageLinkProps(
                      target.environmentId,
                      target.app.overviewTool,
                      { args: { action: "trash" } },
                      isReadOnlyPageTool(target.shown, target.app.overviewTool),
                    )}
                  />
                }
              >
                {gt`Open`}
              </Button>
            }
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}
