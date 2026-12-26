import { normalizeSecureRelayUrl } from "./relayUrl.ts";

/** Plana keeps manual `/pair?host=...` and manual remote-link pairing off; flip here, not via env. */
export const isManualPairingAllowed = (): boolean => false;

/** Relay-provisioned sandboxes (`T3CODE_ENVIRONMENT_ID` set) never serve web UI HTML directly. */
export const isDirectWebUiAllowed = (provisionedEnvironmentId: string | undefined): boolean =>
  !provisionedEnvironmentId?.trim();

export const directWebUiRedirectUrl = (hostedAppUrl: string | undefined): string | null =>
  normalizeSecureRelayUrl(hostedAppUrl ?? "");
