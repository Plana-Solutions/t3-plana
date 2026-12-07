export const SIGN_IN_PATH = "/sign-in";
export const SET_PASSWORD_PATH = "/set-password";

/** Only same-origin paths may follow a sign-in, so a crafted link cannot bounce users to another site. */
export function sanitizeReturnTo(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !/^\/[/\\]/u.test(value)
    ? value
    : "/";
}

export function signInUrl(returnTo: string): string {
  const safe = sanitizeReturnTo(returnTo);
  return safe === "/" ? SIGN_IN_PATH : `${SIGN_IN_PATH}?redirect=${encodeURIComponent(safe)}`;
}

export function isAuthPagePath(pathname: string): boolean {
  return pathname === SIGN_IN_PATH || pathname === SET_PASSWORD_PATH;
}

export function openSignIn(): void {
  const { pathname, search, hash } = window.location;
  window.location.assign(signInUrl(`${pathname}${search}${hash}`));
}
