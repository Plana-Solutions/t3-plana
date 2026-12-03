import { ClerkProvider, SignIn, useAuth, useClerk } from "@clerk/react";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { isElectron } from "../../env";
import {
  PrimaryEnvironmentRequestError,
  submitClerkSessionToken,
} from "../../environments/primary";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  StandalonePage,
  StandalonePageHeader,
  StandalonePageViewport,
} from "../ui/standalone-page";
import { resolveClerkSignInProps } from "./authRedirect";
import { clerkAppearance } from "./clerkAppearance";
import { retryClerkLoad, useClerkLoadFailed } from "./clerkLoadFailure";

const UNREACHABLE_MESSAGE = msg("Could not reach this environment. Try again.");
const isPrimaryEnvironmentRequestError = Schema.is(PrimaryEnvironmentRequestError);

function pairReturnUrl(): string {
  // Strip Clerk hash-routing fragments so post-sign-in/sign-out returns cleanly to /pair.
  const url = new URL(window.location.href);
  url.hash = "";
  return url.toString();
}

/** Lazy-loaded so servers that pair never download Clerk. */
export default function ClerkLoginSurface({
  publishableKey,
  onAuthenticated,
}: {
  readonly publishableKey: string;
  readonly onAuthenticated: () => void;
}) {
  const alreadyProvidedByRoot =
    hasCloudPublicConfig() && resolveCloudPublicConfig().clerkPublishableKey === publishableKey;
  if (alreadyProvidedByRoot) {
    return <ClerkLoginGate onAuthenticated={onAuthenticated} />;
  }
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey}>
      <ClerkLoginGate onAuthenticated={onAuthenticated} />
    </ClerkProvider>
  );
}

function ClerkLoginGate({ onAuthenticated }: { readonly onAuthenticated: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const clerk = useClerk();
  const { isLoaded, isSignedIn, sessionId, getToken } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const [failure, setFailure] = useState<{
    readonly sessionId: string;
    readonly message: string;
  } | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const exchangeAttemptRef = useRef<string | null>(null);

  const exchangeSession = useEffectEvent((currentSessionId: string) => {
    void getToken({ skipCache: true })
      .then((token) =>
        token
          ? submitClerkSessionToken(token)
          : Promise.reject(new Error("Clerk returned no session token.")),
      )
      .then(
        () => {
          onAuthenticated();
        },
        (error: unknown) => {
          const unauthorized = isPrimaryEnvironmentRequestError(error) && error.status === 401;
          setFailure({
            sessionId: currentSessionId,
            message: unauthorized
              ? gt`This account can't open this workspace. Ask the person who invited you.`
              : messages(UNREACHABLE_MESSAGE),
          });
        },
      );
  });

  const attemptKey = sessionId ? `${sessionId}:${retryCount}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- trades each new Clerk session for this server's session cookie once Clerk reports it
  useEffect(() => {
    if (!isSignedIn || !sessionId || !attemptKey || exchangeAttemptRef.current === attemptKey) {
      return;
    }
    exchangeAttemptRef.current = attemptKey;
    exchangeSession(sessionId);
  }, [attemptKey, isSignedIn, sessionId]);

  const activeFailure =
    failure !== null && failure.sessionId === sessionId ? failure.message : null;

  if (loadFailed) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Could not load sign-in`}
          description={messages(UNREACHABLE_MESSAGE)}
        />
        <div className="mt-6">
          <Button size="sm" type="button" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        </div>
      </StandalonePage>
    );
  }

  if (!isLoaded) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Sign in`}
          description={gt`One moment while your account loads.`}
        />
        <Spinner className="mt-6" size="lg" tone="muted" />
      </StandalonePage>
    );
  }

  if (!isSignedIn) {
    const signInProps = resolveClerkSignInProps(pairReturnUrl(), isElectron);
    return (
      <StandalonePageViewport>
        <SignIn routing="hash" {...signInProps} />
      </StandalonePageViewport>
    );
  }

  if (activeFailure === null) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={<T>Signing you in…</T>}
          description={gt`One moment while your account loads.`}
        />
        <Spinner className="mt-6" size="lg" tone="muted" />
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <StandalonePageHeader title={gt`Sign-in refused`} description={activeFailure} />
      <div className="mt-6 flex flex-wrap gap-2">
        <Button
          size="sm"
          type="button"
          onClick={() => {
            setFailure(null);
            setRetryCount((count) => count + 1);
          }}
        >
          <T>Try again</T>
        </Button>
        <Button
          size="sm"
          variant="outline"
          type="button"
          onClick={() => {
            exchangeAttemptRef.current = null;
            setFailure(null);
            void clerk.signOut({ redirectUrl: pairReturnUrl() });
          }}
        >
          <T>Use another account</T>
        </Button>
      </div>
    </StandalonePage>
  );
}
