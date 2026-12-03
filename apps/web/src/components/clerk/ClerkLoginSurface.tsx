import { ClerkProvider, SignIn, useAuth, useClerk } from "@clerk/react";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { submitClerkSessionToken } from "../../environments/primary";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { clerkAppearance } from "./clerkAppearance";

/** Lazy-loaded so servers that pair never download Clerk. */
export default function ClerkLoginSurface({
  publishableKey,
  onAuthenticated,
}: {
  readonly publishableKey: string;
  readonly onAuthenticated: () => void;
}) {
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey}>
      <div className="flex min-h-dvh items-center justify-center bg-background p-4">
        <ClerkLoginGate onAuthenticated={onAuthenticated} />
      </div>
    </ClerkProvider>
  );
}

function ClerkLoginGate({ onAuthenticated }: { readonly onAuthenticated: () => void }) {
  const gt = useGT();
  const clerk = useClerk();
  const { isLoaded, isSignedIn, sessionId, getToken } = useAuth();
  const [failure, setFailure] = useState<string | null>(null);
  const exchangedSessionRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- trades each new Clerk session for this server's session cookie once Clerk reports it
  useEffect(() => {
    if (!isSignedIn || !sessionId || exchangedSessionRef.current === sessionId) return;
    exchangedSessionRef.current = sessionId;
    setFailure(null);
    void getToken({ skipCache: true })
      .then((token) => {
        if (!token) throw new Error("Clerk returned no session token.");
        return submitClerkSessionToken(token);
      })
      .then(onAuthenticated, () =>
        setFailure(gt`This account can't open this workspace. Ask the person who invited you.`),
      );
  }, [isSignedIn, sessionId, getToken, onAuthenticated, gt]);

  if (!isLoaded) return null;
  if (!isSignedIn) return <SignIn routing="hash" />;

  if (failure === null) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Signing you in…</T>
      </p>
    );
  }

  return (
    <div className="flex w-full max-w-sm flex-col gap-4">
      <Alert variant="error">
        <AlertDescription>{failure}</AlertDescription>
      </Alert>
      <Button
        variant="outline"
        onClick={() => {
          exchangedSessionRef.current = null;
          void clerk.signOut();
        }}
      >
        <T>Use another account</T>
      </Button>
    </div>
  );
}
