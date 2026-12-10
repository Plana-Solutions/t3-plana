/** The auth origin (the Worker is routed at `<origin>/api/plana-auth`), or null when sign-in is not set up. */
export function resolvePlanaAuthUrl(): string | null {
  const url = (import.meta.env.VITE_PLANA_AUTH_URL as string | undefined)
    ?.trim()
    .replace(/\/+$/u, "");
  return url || null;
}

/** Desktop has no first-party cookie for the dashboard origin, so it keeps running without sign-in. */
export function isPlanaAuthConfigured(): boolean {
  return (
    resolvePlanaAuthUrl() !== null &&
    (typeof window === "undefined" || window.desktopBridge === undefined)
  );
}
