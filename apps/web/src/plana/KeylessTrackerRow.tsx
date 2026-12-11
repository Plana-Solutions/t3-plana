import { useAtomValue } from "@effect/atom-react";
import { boundIssueTrackerScopes } from "@t3tools/client-runtime/state/issue-trackers";
import type {
  EnvironmentId,
  IssueTrackerConnection,
  IssueTrackerConnectionList,
} from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { issueTrackerPresentation } from "../components/issue/issuePresentation";
import { SettingsRow } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsibleContent } from "../components/ui/collapsible";
import { cn } from "../lib/utils";
import { issueTrackerEnvironment } from "../state/issueTrackers";
import { useAtomCommand } from "../state/use-atom-command";

/**
 * Settings row for a tracker the server reaches over a connection it already has, such as
 * Executor: upstream's tracker row without the credential. `children` is upstream's project
 * picker. It stays while the connection is down, so a linked project can still be unlinked.
 */
export function KeylessTrackerRow({
  environmentId,
  tracker,
  bindings,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { Icon } = issueTrackerPresentation(tracker.tracker);
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `check ${tracker.displayName}`,
  });
  const [isExpanded, setIsExpanded] = useState(false);
  const [checking, setChecking] = useState(false);
  const usable = tracker.account !== null;
  // Connecting a keyless tracker stores nothing: the server reads its status again.
  const recheck = async () => {
    setChecking(true);
    try {
      await connect({ environmentId, input: { tracker: tracker.tracker, token: null } });
    } finally {
      setChecking(false);
    }
  };
  const linked = Object.values(bindings).filter(
    (binding) => boundIssueTrackerScopes(tracker, binding).length > 0,
  ).length;
  // Upstream's line says "Connected as"; here the account is a server, not a person.
  const summary = !usable
    ? (tracker.detail ?? gt`Not connected.`)
    : linked === 0
      ? gt`Connected to ${{ account: tracker.account }} · no projects linked yet. Link one to a ${{ scope: tracker.scopeNoun }} to list its issues.`
      : gt`${plural(
          { count: linked },
          {
            one: part`Connected to ${{ account: tracker.account }} · ${{ count: linked }} project linked`,
            other: part`Connected to ${{ account: tracker.account }} · ${{ count: linked }} projects linked`,
          },
        )}`;

  return (
    <div className="first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20">
      <div className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              <Icon className="size-4.5 text-foreground/80" />
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                  usable ? "bg-success" : "bg-muted-foreground/35",
                )}
              />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {tracker.displayName}
            </span>
          </div>
          <p className="text-xs leading-normal text-muted-foreground/80">{summary}</p>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => setIsExpanded((open) => !open)}
          aria-expanded={isExpanded}
          aria-label={gt`Toggle ${{ tracker: tracker.displayName }} details`}
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
          />
        </Button>
      </div>
      <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
        <CollapsibleContent keepMounted>
          <fieldset disabled={!canEdit} className="contents">
            <div className="px-3 pb-4 pt-1 sm:px-4">
              <SettingsRow
                title={gt`Connection`}
                description={
                  usable
                    ? gt`Uses the app server from Settings → Tools, so there is no key to add here.`
                    : summary
                }
                control={
                  usable ? undefined : (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={checking}
                      onClick={() => void recheck()}
                    >
                      <T>Retry</T>
                    </Button>
                  )
                }
              />
              {children}
            </div>
          </fieldset>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
