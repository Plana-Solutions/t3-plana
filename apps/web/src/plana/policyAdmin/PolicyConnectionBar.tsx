import { T, useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";

export function PolicyConnectionBar(props: {
  readonly apiUrl: string;
  readonly orgId: string;
  readonly adminToken: string;
  readonly busy: boolean;
  readonly onApiUrlChange: (value: string) => void;
  readonly onOrgIdChange: (value: string) => void;
  readonly onAdminTokenChange: (value: string) => void;
  readonly onLoad: () => void;
}): ReactNode {
  const gt = useGT();

  return (
    <section className="grid gap-2.5 rounded-lg border border-border bg-card p-3 sm:grid-cols-4">
      <div className="flex flex-col gap-1 sm:col-span-2">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="plana-api-url">
          <T>Policy Worker URL (infra/plana)</T>
        </label>
        <Input
          id="plana-api-url"
          onChange={(event) => props.onApiUrlChange(event.target.value)}
          placeholder="https://plana-policy-api.workers.dev"
          value={props.apiUrl}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="plana-org-id">
          <T>Org ID</T>
        </label>
        <Input
          id="plana-org-id"
          onChange={(event) => props.onOrgIdChange(event.target.value)}
          placeholder="acme"
          value={props.orgId}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="plana-token">
          <T>Admin Token</T>
        </label>
        <div className="flex gap-1.5">
          <Input
            id="plana-token"
            onChange={(event) => props.onAdminTokenChange(event.target.value)}
            placeholder={gt`Bearer token`}
            type="password"
            value={props.adminToken}
          />
          <Button
            aria-label={gt`Load from control plane`}
            disabled={props.busy}
            onClick={props.onLoad}
            size="icon"
            type="button"
            variant="outline"
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
      </div>
    </section>
  );
}
