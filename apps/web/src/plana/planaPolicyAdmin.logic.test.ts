import { describe, expect, it, vi } from "vite-plus/test";

import { createVividThemeColors, publishedThemeDefinitions } from "../themePalette";
import {
  createInitialPolicyDraft,
  deleteControlPlaneSecret,
  draftToPolicyDocument,
  fetchControlPlaneState,
  policyDocumentToDraft,
  policyThemeFromCustomTheme,
  resolvePreviewRows,
  validatePolicyDraft,
} from "./planaPolicyAdmin.logic";

describe("planaPolicyAdmin.logic", () => {
  it("builds a valid ManagedPolicyDocument from a draft", () => {
    const draft = {
      ...createInitialPolicyDraft(undefined),
      organization: "Acme Fastigheter",
      maxRuntimeMode: "auto-accept-edits" as const,
      telemetryAllowed: false,
      clientSettings: {
        toolCallVisibility: { value: "zen", locked: false },
        language: { value: "sv", locked: true },
      },
    };
    expect(validatePolicyDraft(draft)).toBeUndefined();
    const doc = draftToPolicyDocument(draft);
    expect(doc.organization).toBe("Acme Fastigheter");
    expect(doc.ui?.shell).toBe("plana");
    expect(doc.limits).toEqual({ maxRuntimeMode: "auto-accept-edits", telemetry: false });
    expect(doc.clientSettings).toEqual(draft.clientSettings);
  });

  it("publishes a library theme that every client renders with the same colors", () => {
    const libraryTheme = {
      id: "plana",
      label: "Plana",
      appearance: "light" as const,
      colors: createVividThemeColors("light", "#faf8f5", "#2f5d4a"),
    };
    const draft = {
      ...createInitialPolicyDraft(undefined),
      theme: policyThemeFromCustomTheme(libraryTheme, true),
    };
    expect(validatePolicyDraft(draft)).toBeUndefined();
    const doc = draftToPolicyDocument(draft);
    expect(policyDocumentToDraft(doc).theme).toEqual(draft.theme);

    const [rendered] = publishedThemeDefinitions([doc.ui!.theme!.value]);
    expect(rendered?.colors).toEqual(libraryTheme.colors);
  });

  it("computes effective preview origins across Plana defaults, org rules, and user overrides", () => {
    const draft = {
      ...createInitialPolicyDraft(undefined),
      clientSettings: {
        toolCallVisibility: { value: "zen", locked: false },
        language: { value: "sv", locked: true },
      },
    };
    const rows = resolvePreviewRows({
      draft,
      userOverrides: {
        toolCallVisibility: "hideSuccessful",
        language: "en",
      },
    });
    const toolRow = rows.find((row) => row.key === "toolCallVisibility");
    const langRow = rows.find((row) => row.key === "language");
    expect(toolRow).toEqual({
      key: "toolCallVisibility",
      value: "hideSuccessful",
      origin: "User",
      locked: false,
    });
    expect(langRow).toEqual({
      key: "language",
      value: "sv",
      origin: "Locked by org",
      locked: true,
    });
  });

  it("preserves unmanaged settings, limits, and settingsSections across load and publish", () => {
    const original = {
      schemaVersion: 1 as const,
      organization: "Acme Fastigheter",
      settings: {
        enableAgentBrowserAccess: { value: false, locked: true },
      },
      ui: {
        shell: "plana" as const,
        hidden: ["git", "dev"] as const,
        settingsSections: ["/settings/general", "/settings/appearance"] as const,
      },
      limits: {
        clients: ["desktop"] as const,
        previewTunnel: false,
        telemetry: false,
      },
    };
    const draft = policyDocumentToDraft(original);
    const rebuilt = draftToPolicyDocument({ ...draft, telemetryAllowed: true });
    expect(rebuilt.settings).toEqual(original.settings);
    expect(rebuilt.ui?.settingsSections).toEqual(["/settings/general", "/settings/appearance"]);
    expect(rebuilt.limits).toEqual({
      clients: ["desktop"],
      previewTunnel: false,
    });
  });

  it("keeps the Braintrust block when an unrelated edit is published", () => {
    const braintrust = { project: "plana-development", tracing: { enabled: true } };
    const draft = policyDocumentToDraft({ schemaVersion: 1, organization: "Acme", braintrust });
    const rebuilt = draftToPolicyDocument({ ...draft, telemetryAllowed: false });
    expect(rebuilt.braintrust).toEqual(braintrust);
    expect(validatePolicyDraft({ ...draft, telemetryAllowed: false })).toBeUndefined();
  });
});

describe("control plane auth", () => {
  const conn = (token: string | null) => ({
    apiUrl: "https://policy.plana.test",
    orgId: "org_genova",
    userId: "anna@genova.se",
    getBearerToken: () => Promise.resolve(token),
  });

  it("sends the signed-in user's Clerk token for the picked organization", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    try {
      const result = await deleteControlPlaneSecret({
        conn: conn("clerk-jwt"),
        scope: "org",
        name: "API_KEY",
      });
      expect(result.ok).toBe(false);
      expect(requests).toEqual([
        {
          url: "https://policy.plana.test/v1/orgs/org_genova/secrets?name=API_KEY",
          authorization: "Bearer clerk-jwt",
        },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends nothing while signed out", async () => {
    let fetched = false;
    vi.stubGlobal("fetch", () => {
      fetched = true;
      return Promise.resolve(new Response(null));
    });
    try {
      const result = await fetchControlPlaneState(conn(null), "org");
      expect(result).toEqual({ ok: false, error: "Sign in to manage this organization." });
      expect(fetched).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
