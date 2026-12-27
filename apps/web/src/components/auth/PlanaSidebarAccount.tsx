import { T, useGT } from "gt-react";
import { LogOutIcon } from "lucide-react";

import { signOutOfPlana, usePlanaAuth } from "../../auth/planaAuthClient";
import { isPlanaAuthConfigured } from "../../auth/planaAuthConfig";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

export function PlanaSidebarAccount() {
  if (!isPlanaAuthConfigured()) return null;
  return <ConfiguredPlanaSidebarAccount />;
}

function ConfiguredPlanaSidebarAccount() {
  const { isSignedIn, email, platformRole } = usePlanaAuth();
  const gt = useGT();
  if (!isSignedIn) return null;
  return (
    <SidebarMenu>
      {platformRole !== "user" && (
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => window.location.assign("/?platform")}>
            <T>Platform administration</T>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
      <SidebarMenuItem>
        <SidebarMenuButton title={email ?? undefined} onClick={() => void signOutOfPlana()}>
          <LogOutIcon aria-label={gt`Sign out`} />
          <span className="truncate">
            <T>Sign out</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
