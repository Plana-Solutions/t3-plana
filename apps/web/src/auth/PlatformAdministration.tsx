import { T, useGT } from "gt-react";
import { useState } from "react";

import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { requestConfirmDialog } from "../confirmDialog";
import { PlanaOrganizationMembers } from "../plana/PlanaOrganizationMembers";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { authClient, reloadPlatformAccount, signOutOfPlana } from "./planaAuthClient";

export function PlatformAdministration({
  impersonating,
  role,
  email,
  orgId,
}: {
  readonly impersonating: boolean;
  readonly role: string;
  readonly email: string | null;
  readonly orgId: string | null;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<{
    id: string;
    email: string;
    name: string;
    emailVerified: boolean;
    banned?: boolean | null | undefined;
    role?: string | null | undefined;
  } | null>(null);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch {
      setError(gt`Something went wrong. Please try again.`);
    }
    setBusy(false);
  };
  const lookup = async (value: string) => {
    setAccount(null);
    const result = await authClient.admin.listUsers({
      query: {
        filterField: "email",
        filterOperator: "eq",
        filterValue: value.trim().toLowerCase(),
        limit: 1,
      },
    });
    if (result.error) throw result.error;
    const user = result.data.users[0];
    if (user) setAccount(user);
    else setError(gt`Account not found.`);
  };
  const switchAccount = async (userId?: string) => {
    const result = userId
      ? await authClient.admin.impersonateUser({ userId })
      : await authClient.admin.stopImpersonating();
    if (result.error) throw result.error;
    reloadPlatformAccount();
  };
  return (
    <StandalonePage>
      <ConfirmDialogHost />
      <StandalonePageHeader
        context={impersonating || role === "user" ? null : role}
        title={
          impersonating
            ? gt`Managing company members`
            : role === "user"
              ? gt`No organization`
              : gt`Platform administration`
        }
        description={email}
      />
      <div className="mt-6 space-y-4">
        {impersonating ? (
          <>
            <p className="text-sm">
              <T>You are signed in as this customer for up to 10 minutes. Changes are live.</T>
            </p>
            <Button disabled={busy} onClick={() => void run(() => switchAccount())}>
              <T>Return to my account</T>
            </Button>
            {orgId ? <PlanaOrganizationMembers /> : <p>{gt`No organization`}</p>}
          </>
        ) : role === "pending" ? (
          <p>{gt`Waiting for an administrator to assign your role.`}</p>
        ) : (
          <>
            {role === "user" ? (
              <p className="text-sm">
                <T>
                  Your account is not a member of an organization yet. Ask your administrator for an
                  invite, or sign in with another account.
                </T>
              </p>
            ) : (
              <p className="text-sm">
                <T>Use Plana Operations in Executor to set up companies and invite owners.</T>
              </p>
            )}
            {(role === "admin" || role === "support") && (
              <>
                <form
                  className="flex items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const value = String(new FormData(event.currentTarget).get("email"));
                    void run(() => lookup(value));
                  }}
                >
                  <label className="flex min-w-0 flex-1 flex-col gap-2 text-sm">
                    <T>Email</T>
                    <Input
                      nativeInput
                      name="email"
                      type="email"
                      required
                      disabled={busy}
                      onChange={() => setAccount(null)}
                    />
                  </label>
                  <Button type="submit" disabled={busy}>
                    <T>Search</T>
                  </Button>
                </form>
                {account && (
                  <div className="space-y-2 break-all">
                    <p>
                      {account.name} · {account.email}
                    </p>
                    <p className="text-sm">
                      {account.emailVerified ? gt`Verified` : gt`Unverified`}
                    </p>
                    {role === "admin" && (account.role ?? "user") === "user" && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          disabled={busy || !!account.banned}
                          onClick={() => void run(() => switchAccount(account.id))}
                        >
                          <T>Sign in as customer</T>
                        </Button>
                        <AccountAction
                          email={account.email}
                          disabled={busy}
                          label={gt`Revoke sessions`}
                          onConfirm={() =>
                            void run(async () => {
                              const result = await authClient.admin.revokeUserSessions({
                                userId: account.id,
                              });
                              if (result.error) throw result.error;
                              setAccount(null);
                            })
                          }
                        />
                        <AccountAction
                          email={account.email}
                          disabled={busy}
                          label={account.banned ? gt`Unban user` : gt`Ban user`}
                          onConfirm={() =>
                            void run(async () => {
                              const result = account.banned
                                ? await authClient.admin.unbanUser({ userId: account.id })
                                : await authClient.admin.banUser({ userId: account.id });
                              if (result.error) throw result.error;
                              await lookup(account.email);
                            })
                          }
                        />
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
            {orgId && (
              <Button onClick={() => window.location.assign("/")}>
                <T>Back to workspace</T>
              </Button>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div>
          <Button variant="outline" disabled={busy} onClick={() => void signOutOfPlana()}>
            <T>Sign out</T>
          </Button>
        </div>
      </div>
    </StandalonePage>
  );
}

function AccountAction({
  email,
  label,
  disabled,
  onConfirm,
}: {
  email: string;
  label: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  return (
    <Button
      disabled={disabled}
      variant="outline"
      onClick={async () => {
        if (await requestConfirmDialog(`${label}?\n${email}`)) onConfirm();
      }}
    >
      {label}
    </Button>
  );
}
