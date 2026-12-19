import { T, useGT } from "gt-react";
import { useState } from "react";

import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { requestConfirmDialog } from "../confirmDialog";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { authClient, reloadPlatformAccount, signOutOfPlana } from "./planaAuthClient";

export function PlatformAdministration({
  role,
  email,
  orgId,
}: {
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
  const switchAccount = async (userId: string) => {
    const result = await authClient.admin.impersonateUser({ userId });
    if (result.error) throw result.error;
    await reloadPlatformAccount("/");
  };
  return (
    <StandalonePage>
      <ConfirmDialogHost />
      <StandalonePageHeader
        context={role === "user" ? null : role}
        title={role === "user" ? gt`No organization` : gt`Platform administration`}
        description={email}
      />
      <div className="mt-6 space-y-4">
        {role === "pending" ? (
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

export function ImpersonationBar({ email }: { email: string | null }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const stop = async () => {
    setBusy(true);
    const result = await authClient.admin.stopImpersonating().catch(() => null);
    if (!result || result.error) {
      setFailed(true);
      setBusy(false);
      return;
    }
    await reloadPlatformAccount("/?platform");
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-accent px-3 py-1 text-sm text-accent-foreground">
      <strong className="truncate">{email}</strong>
      <span>
        <T>You are signed in as this customer for up to 10 minutes. Changes are live.</T>
      </span>
      <Button size="sm" disabled={busy} onClick={() => void stop()}>
        <T>Return to my account</T>
      </Button>
      {failed && (
        <>
          <span role="alert">{gt`Something went wrong. Please try again.`}</span>
          <Button variant="outline" size="sm" onClick={() => void signOutOfPlana()}>
            <T>Sign out</T>
          </Button>
        </>
      )}
    </div>
  );
}
