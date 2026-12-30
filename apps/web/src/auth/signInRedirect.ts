export const SIGN_IN_PATH = "/sign-in";
export const SET_PASSWORD_PATH = "/set-password";

/** Only same-origin paths may follow a sign-in, so a crafted link cannot bounce users to another site. */
export function sanitizeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  // Resolve it the way the browser will: URL parsing drops tabs and newlines and reads `\` as `/`.
  const base = "https://return-to.invalid";
  try {
    const resolved = new URL(value, base);
    if (resolved.origin !== base || resolved.pathname.startsWith("//")) return "/";
    const candidate = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    // Re-parse the serialized target so `location.assign(candidate)` cannot resolve to another origin.
    const reparsed = new URL(candidate, base);
    if (reparsed.origin !== base || reparsed.pathname.startsWith("//")) return "/";
    return candidate;
  } catch {
    return "/";
  }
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
