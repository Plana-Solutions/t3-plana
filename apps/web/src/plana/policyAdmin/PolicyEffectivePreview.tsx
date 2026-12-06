import { T, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Badge } from "../../components/ui/badge";
import {
  EFFECTIVE_ORIGIN_LABELS,
  type PolicyAdminDraft,
  type PreviewResolutionRow,
} from "../planaPolicyAdmin.logic";

export function PolicyEffectivePreview(props: {
  readonly previewUserId: string;
  readonly draft: PolicyAdminDraft;
  readonly previewRows: ReadonlyArray<PreviewResolutionRow>;
}): ReactNode {
  const m = useMessages();

  return (
    <aside className="flex min-w-0 flex-col gap-3 self-start rounded-lg border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="shrink-0 text-sm font-medium text-foreground">
          <T>Effective Preview</T>
        </h2>
        <span className="truncate text-xs text-muted-foreground">{props.previewUserId}</span>
      </div>
      <div className="flex flex-col gap-2.5 text-xs">
        <div className="flex items-center justify-between gap-2 border-b border-border/50 pb-1.5">
          <span className="font-mono text-muted-foreground">ui.shell</span>
          <span className="font-medium text-foreground">{props.draft.shell}</span>
        </div>
        <div className="flex flex-col gap-0.5 border-b border-border/50 pb-1.5">
          <span className="font-mono text-muted-foreground">ui.hidden</span>
          <span className="break-words font-medium text-foreground">
            {props.draft.hidden.length === 0 ? <T>none</T> : props.draft.hidden.join(", ")}
          </span>
        </div>
        {props.previewRows.map((row) => (
          <div
            className="flex flex-col gap-1 border-b border-border/50 pb-1.5 last:border-b-0 last:pb-0"
            key={row.key}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-muted-foreground">{row.key}</span>
              <Badge size="sm" variant={row.locked ? "warning" : "secondary"}>
                {m(EFFECTIVE_ORIGIN_LABELS[row.origin])}
              </Badge>
            </div>
            <span className="font-medium text-foreground">{String(row.value)}</span>
          </div>
        ))}
      </div>
    </aside>
  );
}
