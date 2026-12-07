import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
// Plana's interface font, for policy `clientSettings.fontFamilySans`; browsers fetch it only when used.
import "@fontsource-variable/instrument-sans";
import "./index.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { hasCloudPublicConfig } from "./cloud/publicConfig";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

const router = startAppServices();

const app = <AppRoot router={router} />;

// Loaded only when sign-in is configured, so cloudless local mode never downloads the auth client.
const managedAuthModule = hasCloudPublicConfig() ? import("./cloud/managedAuth") : null;

export const startup = Promise.all([
  managedAuthModule?.then((module) => module.ManagedRelayAuthProvider) ?? null,
  // Chained so settings have usually hydrated; English resolves without a chunk load.
  router.load().then(whenLocaleReady),
])
  .then(([ManagedRelayAuthProvider]) => {
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        {ManagedRelayAuthProvider ? (
          <ManagedRelayAuthProvider>{app}</ManagedRelayAuthProvider>
        ) : (
          app
        )}
      </React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
