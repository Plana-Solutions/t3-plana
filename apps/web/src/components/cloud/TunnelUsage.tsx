import { usePrimaryUiSurfaces } from "../../uiSurfaces";
import { TriangleAlertIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { useManagedTunnelUsage } from "../../cloud/managedRelayState";
import { cn } from "../../lib/utils";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";

// Above this, one slot per tunnel is too thin to read, so the bar fills instead.
const MAX_SEGMENTS = 10;

const T3CHAT_SUBSCRIPTION_URL = "https://t3.chat/settings/subscription";

/** Holds the meter's height while usage loads, so the rows below it stay put. */
export function TunnelUsageMeterSkeleton() {
  return (
    <div aria-hidden className="flex max-w-sm flex-col gap-1.5">
      <div className="flex h-4 items-center">
        <Skeleton shape="pill" className="h-3 w-32" />
      </div>
      <Skeleton shape="pill" className="h-1.5 w-full" />
    </div>
  );
}

/** "2 of 3 tunnels in use" with one bar slot per tunnel. */
export function TunnelUsageMeter({
  used,
  limit,
}: {
  readonly used: number;
  readonly limit: number;
}) {
  const gt = useGT();
  const full = used >= limit;
  const fill = full ? "bg-warning" : "bg-foreground/72";
  return (
    <div className="flex max-w-sm flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className={cn("tabular-nums", full ? "text-warning-foreground" : "text-foreground")}>
          {gt`${{ used }} of ${{ limit }} tunnels in use`}
        </span>
      </div>
      <div
        role="meter"
        aria-label={gt`T3 Connect tunnels in use`}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={used}
        className="flex h-1.5 gap-1"
      >
        {limit <= MAX_SEGMENTS ? (
          Array.from({ length: limit }, (_, index) => (
            <span
              key={index}
              className={cn("flex-1 rounded-full", index < used ? fill : "bg-muted")}
            />
          ))
        ) : (
          <span className="flex-1 overflow-hidden rounded-full bg-muted">
            <span
              className={cn("block h-full rounded-full", fill)}
              style={{ width: `${Math.min(100, (used / limit) * 100)}%` }}
            />
          </span>
        )}
      </div>
    </div>
  );
}

/** Shown when the relay refuses a new tunnel because the account is at its cap. */
export function TunnelLimitAlert() {
  const gt = useGT();
  const offered = useManagedTunnelUsage().upgrade;
  const upgrade = usePrimaryUiSurfaces().visible("t3Chat") ? offered : null;
  const action =
    upgrade === "pro" || upgrade === "premier" ? (
      <Button
        size="sm"
        render={<a href={T3CHAT_SUBSCRIPTION_URL} target="_blank" rel="noopener noreferrer" />}
      >
        <T>Upgrade on T3 Chat</T>
      </Button>
    ) : null;
  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>You&apos;re out of tunnels (they cost us money).</T>
      </AlertTitle>
      <AlertDescription>
        {upgrade === "link"
          ? gt`Switch to Tailscale or get more tunnels by linking your T3 Chat sub (sorry!)`
          : upgrade
            ? gt`Switch to Tailscale or get more tunnels by upgrading your T3 Chat sub (sorry!)`
            : gt`Switch to Tailscale or deregister an environment you no longer use (sorry!)`}
      </AlertDescription>
      {action ? <AlertAction>{action}</AlertAction> : null}
    </Alert>
  );
}
