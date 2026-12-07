import { T, useGT } from "gt-react";
import { useState, type SubmitEvent } from "react";

import { authClient } from "../../auth/planaAuthClient";
import { SIGN_IN_PATH } from "../../auth/signInRedirect";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { PlanaAuthPage } from "./PlanaAuthPage";

const MIN_PASSWORD_LENGTH = 8;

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
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(gt`Use at least ${{ count: MIN_PASSWORD_LENGTH }} characters.`);
      return;
    }
    if (password !== confirmation) {
      setError(gt`The passwords do not match.`);
      return;
    }
    setBusy(true);
    setError(null);
    const { error: resetError } = await authClient.resetPassword({ newPassword: password, token });
    if (resetError) {
      setBusy(false);
      setError(gt`This link has expired. Ask for a new one from the sign-in page.`);
      return;
    }
    window.location.assign(SIGN_IN_PATH);
  };

  return (
    <PlanaAuthPage
      title={gt`Set your password`}
      description={gt`Choose a password, then sign in with it.`}
    >
      <form className="space-y-4" onSubmit={(event) => void submit(event)}>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="new-password">
            <T>New password</T>
          </label>
          <Input
            id="new-password"
            autoComplete="new-password"
            disabled={busy}
            nativeInput
            onChange={(event) => setPassword(event.currentTarget.value)}
            required
            type="password"
            value={password}
          />
        </div>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="confirm-password">
            <T>Repeat password</T>
          </label>
          <Input
            id="confirm-password"
            autoComplete="new-password"
            disabled={busy}
            nativeInput
            onChange={(event) => setConfirmation(event.currentTarget.value)}
            required
            type="password"
            value={confirmation}
          />
        </div>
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
