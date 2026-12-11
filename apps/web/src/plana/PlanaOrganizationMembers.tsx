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

const isAssignableRole = (value: unknown): value is AssignableRole =>
  value === "admin" || value === "member";

/** People in the signed-in user's organization: admins manage them, members only see them. */
export function PlanaOrganizationMembers(): ReactNode {
  if (!isPlanaAuthConfigured()) return null;
  return <PlanaOrganizationMembersContent />;
}

// Kept outside the component so React Compiler does not have to lower a try/finally inside render scope.
async function runOrganizationAction(
  action: () => Promise<{ readonly error: { readonly message?: string | undefined } | null }>,
  refetch: () => Promise<unknown>,
  fallbackError: string,
): Promise<{ readonly ok: boolean; readonly error: string | null }> {
  try {
    const result = await action();
    await refetch();
    return result.error
      ? { ok: false, error: result.error.message ?? fallbackError }
      : { ok: true, error: null };
  } catch {
    return { ok: false, error: fallbackError };
  }
}

function PlanaOrganizationMembersContent(): ReactNode {
  const gt = useGT();
  const organization = authClient.useActiveOrganization();
  const activeMember = authClient.useActiveMember();
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<AssignableRole>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const members = organization.data?.members ?? [];
  const myRole = activeMember.data?.role;
  const canManage = myRole === "owner" || myRole === "admin";
  const roleLabel = (role: string) =>
    role === "owner" ? gt`Owner` : role === "admin" ? gt`Admin` : gt`Member`;

  const run = async (
    action: () => Promise<{ readonly error: { readonly message?: string | undefined } | null }>,
  ) => {
    setBusy(true);
    setError(null);
    const outcome = await runOrganizationAction(
      action,
      () => organization.refetch(),
      gt`Something went wrong. Try again.`,
    );
    if (outcome.error !== null) setError(outcome.error);
    setBusy(false);
    return outcome.ok;
  };

  const invite = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const email = inviteEmail.trim();
    if (!email) return;
    const sent = await run(() =>
      authClient.$fetch("/plana/invite-member", {
        method: "POST",
        body: { email, role: inviteRole },
      }),
    );
    if (sent) setInviteEmail("");
  };

  if (organization.isPending || activeMember.isPending) return null;
  if (!organization.data) return null;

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
          const isSelf = member.id === activeMember.data?.id;
          const editable = canManage && !isSelf && member.role !== "owner";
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
                    <Select
                      disabled={busy}
                      onValueChange={(value) => {
                        if (isAssignableRole(value) && value !== member.role) {
                          void run(() =>
                            authClient.organization.updateMemberRole({
                              memberId: member.id,
                              role: value,
                            }),
                          );
                        }
                      }}
                      value={member.role}
                    >
                      <SelectTrigger aria-label={gt`Role of ${{ name: member.user.name }}`}>
                        <span>{roleLabel(member.role)}</span>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="admin">{gt`Admin`}</SelectItem>
                        <SelectItem value="member">{gt`Member`}</SelectItem>
                      </SelectPopup>
                    </Select>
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
                    {roleLabel(member.role)}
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
          <Select
            disabled={busy}
            onValueChange={(value) => {
              if (isAssignableRole(value)) setInviteRole(value);
            }}
            value={inviteRole}
          >
            <SelectTrigger aria-label={gt`Role`}>
              <span>{roleLabel(inviteRole)}</span>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="admin">{gt`Admin`}</SelectItem>
              <SelectItem value="member">{gt`Member`}</SelectItem>
            </SelectPopup>
          </Select>
          <Button disabled={busy || inviteEmail.trim().length === 0} size="sm" type="submit">
            <T>Send invitation</T>
          </Button>
        </form>
      ) : null}
    </section>
  );
}
