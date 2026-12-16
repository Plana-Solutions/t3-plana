import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { authClient, signOutOfPlana } from "./planaAuthClient";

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
  const [preview, setPreview] = useState<{
    email: string;
    organizationId: string;
    companyRole: string | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear the account snapshot on timeout or when leaving the page.
  useEffect(() => {
    if (!preview) return;
    const close = () => setPreview(null);
    const timer = window.setTimeout(close, 600000);
    window.addEventListener("pagehide", close);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", close);
    };
  }, [preview]);
  const openPreview = async (userId: string) => {
    const result = await authClient.$fetch<NonNullable<typeof preview>>("/plana/preview-account", {
      method: "POST",
      body: { userId },
    });
    if (result.error) throw result.error;
    setPreview(result.data);
  };
  return (
    <StandalonePage>
      <StandalonePageHeader
        context={preview ? preview.companyRole : role === "user" ? null : role}
        title={
          preview
            ? gt`Read-only account preview`
            : role === "user"
              ? gt`No organization`
              : gt`Platform administration`
        }
        description={preview?.email ?? email}
      />
      <div className="mt-6 space-y-4">
        {preview ? (
          <>
            <p className="break-all text-sm">{preview.organizationId}</p>
            <p>
              <T>
                This preview is logged and expires after 10 minutes. Chats and files are
                unavailable.
              </T>
            </p>
            <Button disabled={busy} onClick={() => setPreview(null)}>
              <T>End preview</T>
            </Button>
          </>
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
            {(role === "superadmin" || role === "support") && (
              <>
                <form
                  className="flex items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const value = String(new FormData(event.currentTarget).get("email"));
                    void run(() => lookup(value));
                  }}
                >
                  <label className="min-w-0 flex-1 space-y-2 text-sm">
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
                    {role === "superadmin" && (account.role ?? "user") === "user" && (
                      <Button
                        disabled={busy}
                        onClick={() => void run(() => openPreview(account.id))}
                      >
                        <T>Preview account for 10 minutes</T>
                      </Button>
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
