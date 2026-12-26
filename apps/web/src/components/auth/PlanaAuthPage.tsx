import { PLANA_MIN_PASSWORD_LENGTH } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState, type ReactNode, type SubmitEvent } from "react";

import { authClient } from "../../auth/planaAuthClient";
import { SET_PASSWORD_PATH, SIGN_IN_PATH, sanitizeReturnTo } from "../../auth/signInRedirect";
import { Alert, AlertDescription } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

function PlanaAuthPage({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <StandalonePage>
      <StandalonePageHeader title={title} description={description} />
      <div className="mt-6">{children}</div>
    </StandalonePage>
  );
}

const field = (
  id: string,
  label: ReactNode,
  type: "email" | "password",
  autoComplete: string,
  value: string,
  disabled: boolean,
  onChange: (value: string) => void,
) => (
  <div className="space-y-2">
    <label className="text-sm font-medium" htmlFor={id}>
      {label}
    </label>
    <Input
      id={id}
      autoComplete={autoComplete}
      disabled={disabled}
      nativeInput
      onChange={(e) => onChange(e.currentTarget.value)}
      required
      type={type}
      value={value}
    />
  </div>
);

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
    const { error: signInError } = await authClient.signIn.email({ email: email.trim(), password });
    if (signInError) {
      setBusy(false);
      return setError(gt`Wrong email or password.`);
    }
    // A full navigation resets the stores bound to the previous account.
    window.location.assign(sanitizeReturnTo(redirectTo));
  };

  const requestReset = async () => {
    if (!email.trim()) return setError(gt`Enter your email first.`);
    setBusy(true);
    setError(null);
    const { error: resetError } = await authClient.requestPasswordReset({
      email: email.trim(),
      redirectTo: `${window.location.origin}${SET_PASSWORD_PATH}`,
    });
    setBusy(false);
    if (resetError) return setError(gt`Could not send the email. Try again.`);
    setResetSent(true);
  };

  return (
    <PlanaAuthPage
      title={gt`Sign in`}
      description={gt`Use the email address you were invited with.`}
    >
      <form className="space-y-4" onSubmit={(e) => void signIn(e)}>
        {field("sign-in-email", <T>Email</T>, "email", "email", email, busy, setEmail)}
        {field(
          "sign-in-password",
          <T>Password</T>,
          "password",
          "current-password",
          password,
          busy,
          setPassword,
        )}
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

export function SetPasswordSurface({ token }: { readonly token: string | undefined }) {
  const gt = useGT();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!token) {
    return (
      <PlanaAuthPage
        title={gt`This link is not valid`}
        description={gt`The link to set your password is incomplete or has expired.`}
      >
        <Button render={<a href={SIGN_IN_PATH} />}>
          <T>Back to sign in</T>
        </Button>
      </PlanaAuthPage>
    );
  }

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const tooShort = gt`Use at least ${{ count: PLANA_MIN_PASSWORD_LENGTH }} characters.`;
    if (password.length < PLANA_MIN_PASSWORD_LENGTH) return setError(tooShort);
    if (password !== confirmation) return setError(gt`The passwords do not match.`);
    setBusy(true);
    setError(null);
    const { error: resetError } = await authClient.resetPassword({ newPassword: password, token });
    if (resetError) {
      setBusy(false);
      switch (resetError.code) {
        case "INVALID_TOKEN":
        case "USER_NOT_FOUND":
          return setError(gt`This link has expired. Ask for a new one from the sign-in page.`);
        case "PASSWORD_TOO_SHORT":
          return setError(tooShort);
        case "PASSWORD_TOO_LONG":
          return setError(gt`This password is too long.`);
        default:
          return setError(gt`Could not set the password. Try again.`);
      }
    }
    window.location.assign(SIGN_IN_PATH);
  };

  return (
    <PlanaAuthPage
      title={gt`Set your password`}
      description={gt`Choose a password, then sign in with it.`}
    >
      <form className="space-y-4" onSubmit={(e) => void submit(e)}>
        {field(
          "new-password",
          <T>New password</T>,
          "password",
          "new-password",
          password,
          busy,
          setPassword,
        )}
        {field(
          "confirm-password",
          <T>Repeat password</T>,
          "password",
          "new-password",
          confirmation,
          busy,
          setConfirmation,
        )}
        {error ? (
          <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <Button disabled={busy} type="submit">
          <T>Set password</T>
        </Button>
      </form>
    </PlanaAuthPage>
  );
}
