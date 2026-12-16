import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
// Plana's interface font, for policy `clientSettings.fontFamilySans`; browsers fetch it only when used.
import "@fontsource-variable/instrument-sans";
import "./index.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { hasCloudPublicConfig } from "./cloud/publicConfig";
import { isElectron } from "./env";
import { resolvePolicyApiUrl } from "./plana/policyApiUrl";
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
const initialLocaleReady = whenLocaleReady();
const plana = resolvePolicyApiUrl() !== null;
if (plana || isElectron) {
  const pathname = router.state.location.pathname;
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes } = router.getMatchedRoutes(pathname);
  if (matchedRoutes.includes(chatRoute)) {
    for (const route of plana ? matchedRoutes : [chatRoute]) {
      void router.loadRouteChunk(route)?.catch(() => undefined);
    }
    if (plana && (pathname === "/" || pathname.startsWith("/draft/"))) {
      void import("./components/ChatView").catch(() => undefined);
    } else if (plana && pathname.includes("/pages/")) {
      void import("./mcpAppPages/McpAppPageView").catch(() => undefined);
    }
  }
}

export const startup = Promise.all([
  managedAuth,
  initialLocaleReady,
  // Re-check once route loaders settle in case settings changed the active locale.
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
