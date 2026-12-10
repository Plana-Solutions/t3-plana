import { T, useGT } from "gt-react";
import { useState, type SubmitEvent } from "react";

import { authClient } from "../../auth/planaAuthClient";
import { SET_PASSWORD_PATH, sanitizeReturnTo } from "../../auth/signInRedirect";
import { Alert, AlertDescription } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { PlanaAuthPage } from "./PlanaAuthPage";

export function SignInSurface({ redirectTo }: { readonly redirectTo: string | undefined }) {
  const gt = useGT();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetSent, setResetSent] = useState(false);

  const signIn = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setResetSent(false);
    const { error: signInError } = await authClient.signIn.email({
      email: email.trim(),
      password,
    });
    if (signInError) {
      setBusy(false);
      setError(gt`Wrong email or password.`);
      return;
    }
    // A fresh document, so every store starts from the new session.
    window.location.assign(sanitizeReturnTo(redirectTo));
  };

  const requestReset = async () => {
    if (!email.trim()) {
      setError(gt`Enter your email first.`);
      return;
    }
    setBusy(true);
    setError(null);
    const { error: resetError } = await authClient.requestPasswordReset({
      email: email.trim(),
      redirectTo: `${window.location.origin}${SET_PASSWORD_PATH}`,
    });
    setBusy(false);
    if (resetError) {
      setError(gt`Could not send the email. Try again.`);
      return;
    }
    setResetSent(true);
  };

  return (
    <PlanaAuthPage
      title={gt`Sign in`}
      description={gt`Use the email address you were invited with.`}
    >
      <form className="space-y-4" onSubmit={(event) => void signIn(event)}>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="sign-in-email">
            <T>Email</T>
          </label>
          <Input
            id="sign-in-email"
            autoComplete="email"
            disabled={busy}
            nativeInput
            onChange={(event) => setEmail(event.currentTarget.value)}
            required
            type="email"
            value={email}
          />
        </div>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="sign-in-password">
            <T>Password</T>
          </label>
          <Input
            id="sign-in-password"
            autoComplete="current-password"
            disabled={busy}
            nativeInput
            onChange={(event) => setPassword(event.currentTarget.value)}
            required
            type="password"
            value={password}
          />
        </div>
        {error ? (
          <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {resetSent ? (
          <Alert variant="success">
            <AlertDescription>
              <T>If this email has an account, a link to set a new password is on its way.</T>
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={busy} type="submit">
            <T>Sign in</T>
          </Button>
          <InlineButton disabled={busy} onClick={() => void requestReset()} type="button">
            <T>Forgot password?</T>
          </InlineButton>
        </div>
      </form>
    </PlanaAuthPage>
  );
}
