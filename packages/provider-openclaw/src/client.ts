import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { OpenClawSettings } from "./settings.ts";

export const openClawClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("openclaw"),
  label: "OpenClaw",
  featured: false,
  settingsSchema: OpenClawSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#d43b32", dark: "#ff6659" },
    paths: [
      {
        d: "M4 2 6 6 9 3Q11 9 6 11L9 14V9H15V14L18 11Q13 9 15 3L18 6 20 2Q25 9 20 12L15 17 18 21H6L9 17 4 12Q-1 9 4 2Z",
      },
    ],
  },
});
