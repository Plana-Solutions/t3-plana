import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { SettingsSection } from "../../components/settings/settingsLayout";
import type { RemoteAuditRow } from "../planaPolicyAdmin.logic";

export function PolicyAuditTab(props: {
  readonly isRemoteConfigured: boolean;
  readonly auditEntries: ReadonlyArray<RemoteAuditRow>;
}): ReactNode {
  const gt = useGT();

  return (
    <SettingsSection title={gt`Config & Secret Audit Log`}>
      {props.auditEntries.length === 0 ? (
        <p className="p-3 text-xs text-muted-foreground sm:p-4">
          {props.isRemoteConfigured ? (
            <T>No audit events recorded for this organization yet.</T>
          ) : (
            <T>Connect the Policy Worker URL above to inspect org audit history.</T>
          )}
        </p>
      ) : (
        props.auditEntries.map((entry) => (
          <div
            className="flex items-center justify-between gap-3 px-3 py-2 text-xs sm:px-4"
            key={entry.id}
          >
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-foreground">{entry.summary}</span>
              <span className="text-muted-foreground">
                {entry.scope} · {entry.actor}
              </span>
            </div>
            <span className="font-mono text-muted-foreground">
              {entry.createdAt.slice(0, 19).replace("T", " ")}
            </span>
          </div>
        ))
      )}
    </SettingsSection>
  );
}
