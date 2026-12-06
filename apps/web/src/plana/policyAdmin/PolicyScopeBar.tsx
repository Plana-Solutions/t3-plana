import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import type { PolicyAdminScope, PolicyAdminTab } from "../planaPolicyAdmin.logic";

const POLICY_TABS: ReadonlyArray<readonly [PolicyAdminTab, string | Msg]> = [
  ["ui", msg("UI & Client Settings")],
  ["limits", msg("Server & Limits")],
  ["secrets", msg("Secrets (Encrypted)")],
  ["audit", msg("Audit Log")],
];

export function PolicyScopeBar(props: {
  readonly scope: PolicyAdminScope;
  readonly tab: PolicyAdminTab;
  readonly organizationLabel: string;
  readonly previewUserId: string;
  readonly onScopeChange: (scope: PolicyAdminScope) => void;
  readonly onTabChange: (tab: PolicyAdminTab) => void;
  readonly onPreviewUserIdChange: (userId: string) => void;
}): ReactNode {
  const gt = useGT();
  const m = useMessages();

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={gt`Policy scope`}
        >
          <Button
            onClick={() => props.onScopeChange("defaults")}
            size="sm"
            type="button"
            variant={props.scope === "defaults" ? "secondary" : "ghost"}
          >
            <T>Plana Defaults</T>
          </Button>
          <span className="text-xs text-muted-foreground" aria-hidden="true">
            →
          </span>
          <Button
            onClick={() => props.onScopeChange("org")}
            size="sm"
            type="button"
            variant={props.scope === "org" ? "secondary" : "ghost"}
          >
            <T>
              Org: <Var>{props.organizationLabel}</Var>
            </T>
          </Button>
          <span className="text-xs text-muted-foreground" aria-hidden="true">
            →
          </span>
          <Button
            onClick={() => props.onScopeChange("user")}
            size="sm"
            type="button"
            variant={props.scope === "user" ? "secondary" : "ghost"}
          >
            <T>
              User: <Var>{props.previewUserId}</Var>
            </T>
          </Button>
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            aria-label={gt`Preview user ID`}
            onChange={(event) => props.onPreviewUserIdChange(event.target.value)}
            placeholder="anna@acme.se"
            value={props.previewUserId}
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-border pb-2" role="tablist">
        {POLICY_TABS.map(([id, label]) => (
          <Button
            aria-selected={props.tab === id}
            key={id}
            onClick={() => props.onTabChange(id)}
            role="tab"
            size="sm"
            type="button"
            variant={props.tab === id ? "secondary" : "ghost"}
          >
            {m(label)}
          </Button>
        ))}
      </div>
    </>
  );
}
