import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
// Plana's interface font, for policy `clientSettings.fontFamilySans`; browsers fetch it only when used.
import "@fontsource-variable/instrument-sans";
import "./index.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { hasCloudPublicConfig } from "./cloud/publicConfig";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

const router = startAppServices();

const app = <AppRoot router={router} />;

// Start the Better Auth session alongside the route and locale before mounting React.
const managedAuth = hasCloudPublicConfig()
  ? import("./cloud/managedAuth").then(({ startManagedRelayAuthentication }) => {
      const stop = startManagedRelayAuthentication();
      import.meta.hot?.dispose(stop);
    })
  : null;

const initialRouteLoad = router.load();
if (isElectron) {
  // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes } = router.getMatchedRoutes(router.state.location.pathname);
  if (matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
  }
}

export const startup = Promise.all([
  managedAuth,
  // Chained so settings have usually hydrated; English resolves without a chunk load.
  initialRouteLoad.then(whenLocaleReady),
])
  .then(() => {
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>{app}</React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
