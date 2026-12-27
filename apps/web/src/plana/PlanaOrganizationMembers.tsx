import { primaryRole, isOrgAdminRole } from "@t3tools/shared/planaRoles";
import { T, useGT } from "gt-react";
import { useState, type ReactNode, type SubmitEvent } from "react";

import { authClient } from "../auth/planaAuthClient";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../components/ui/select";

type AssignableRole = "admin" | "member";
const isAssignableRole = (v: unknown): v is AssignableRole => v === "admin" || v === "member";

export function PlanaOrganizationMembers(): ReactNode {
  return isPlanaAuthConfigured() ? <PlanaOrganizationMembersContent /> : null;
}

function PlanaOrganizationMembersContent(): ReactNode {
  const gt = useGT();
  const organization = authClient.useActiveOrganization();
  const activeMember = authClient.useActiveMember();
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<AssignableRole>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (organization.isPending || activeMember.isPending || !organization.data) return null;

  const members = organization.data.members ?? [];
  const canManage = isOrgAdminRole(activeMember.data?.role);
  const roleLabel = (role: string) =>
    role === "owner" ? gt`Owner` : role === "admin" ? gt`Admin` : gt`Member`;

  const run = async (
    action: () => Promise<{ readonly error: { readonly message?: string | undefined } | null }>,
  ) => {
    setBusy(true);
    setError(null);
    let err: string | null = null;
    try {
      const result = await action();
      if (result.error) err = result.error.message ?? gt`Something went wrong. Try again.`;
    } catch {
      err = gt`Something went wrong. Try again.`;
    }
    if (err !== null) setError(err);
    setBusy(false);
    return err === null;
  };

  const invite = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const email = inviteEmail.trim();
    if (!email) return;
    if (
      await run(async () => {
        const result = await authClient.$fetch("/plana/invite-member", {
          method: "POST",
          body: { email, role: inviteRole },
        });
        // Better Auth refreshes its own organization routes. An invite can add a member even if email fails.
        await organization.refetch();
        return result;
      })
    ) {
      setInviteEmail("");
    }
  };

  const renderRoleSelect = (
    ariaLabel: string,
    value: string,
    onChange: (r: AssignableRole) => void,
  ) => (
    <Select
      disabled={busy}
      value={value}
      onValueChange={(next) => isAssignableRole(next) && onChange(next)}
    >
      <SelectTrigger aria-label={ariaLabel}>
        <span>{roleLabel(value)}</span>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value="admin">{gt`Admin`}</SelectItem>
        <SelectItem value="member">{gt`Member`}</SelectItem>
      </SelectPopup>
    </Select>
  );

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
      <div>
        <h2 className="text-sm font-medium text-foreground">
          <T>Members</T>
        </h2>
        <p className="text-xs text-muted-foreground">
          {canManage
            ? gt`Invite people to ${{ organization: organization.data.name }}, change their role or remove them.`
            : gt`People in ${{ organization: organization.data.name }}. Only admins can change this list.`}
        </p>
      </div>
      <ul className="flex flex-col divide-y divide-border/60 rounded-md border border-border/60">
        {members.map((member) => {
          const companyRole = primaryRole(member.role) ?? "member";
          const editable =
            canManage && member.id !== activeMember.data?.id && companyRole !== "owner";
          return (
            <li
              className="flex flex-wrap items-center justify-between gap-3 px-3 py-2"
              key={member.id}
            >
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-sm text-foreground">{member.user.name}</span>
                <span className="truncate text-xs text-muted-foreground">{member.user.email}</span>
              </div>
              <div className="flex items-center gap-2">
                {editable ? (
                  <>
                    {renderRoleSelect(
                      gt`Role of ${{ name: member.user.name }}`,
                      companyRole,
                      (role) => {
                        if (role !== companyRole) {
                          void run(() =>
                            authClient.organization.updateMemberRole({ memberId: member.id, role }),
                          );
                        }
                      },
                    )}
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          authClient.organization.removeMember({ memberIdOrEmail: member.id }),
                        )
                      }
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <T>Remove</T>
                    </Button>
                  </>
                ) : (
                  <Badge size="sm" variant="secondary">
                    {roleLabel(companyRole)}
                  </Badge>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {error ? (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {canManage ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => void invite(event)}
        >
          <Input
            aria-label={gt`Email to invite`}
            className="min-w-56 flex-1"
            disabled={busy}
            onChange={(event) => setInviteEmail(event.target.value)}
            placeholder={gt`name@company.com`}
            type="email"
            value={inviteEmail}
          />
          {renderRoleSelect(gt`Role`, inviteRole, setInviteRole)}
          <Button disabled={busy || !inviteEmail.trim()} size="sm" type="submit">
            <T>Send invitation</T>
          </Button>
        </form>
      ) : null}
    </section>
  );
}
