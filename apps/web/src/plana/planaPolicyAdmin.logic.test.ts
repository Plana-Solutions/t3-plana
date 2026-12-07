import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import { createVividThemeColors, publishedThemeDefinitions } from "../themePalette";
import {
  PolicyControlPlaneRequestError,
  PolicyControlPlaneUrlError,
  createInitialPolicyDraft,
  deleteControlPlaneSecretEffect,
  draftToPolicyDocument,
  fetchControlPlaneStateEffect,
  policyDocumentToDraft,
  policyThemeFromCustomTheme,
  publishControlPlaneStateEffect,
  resolvePreviewRows,
  saveControlPlaneSecretEffect,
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

describe("planaPolicyAdmin Effect HttpClient operations", () => {
  const conn = {
    apiUrl: "https://policy.example.com",
    orgId: "acme",
    adminToken: "secret-token",
    userId: "anna@acme.se",
  };

  effectIt.effect("rejects non-https control-plane URLs with PolicyControlPlaneUrlError", () =>
    Effect.gen(function* () {
      const mockClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
      );
      const error = yield* fetchControlPlaneStateEffect(
        { ...conn, apiUrl: "http://insecure.example.com" },
        "org",
      ).pipe(Effect.provideService(HttpClient.HttpClient, mockClient), Effect.flip);
      expect(error).toBeInstanceOf(PolicyControlPlaneUrlError);
    }),
  );

  effectIt.effect(
    "fetches and schema-decodes org policy, user overrides, secrets, and audit entries",
    () =>
      Effect.gen(function* () {
        const requests: string[] = [];
        const mockClient = HttpClient.make((request) => {
          requests.push(`${request.method} ${request.url}`);
          const url = new URL(request.url);
          if (url.pathname === "/v1/orgs/acme/policy") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json(
                  {
                    schemaVersion: 1,
                    organization: "Acme Fastigheter",
                    ui: { shell: "plana", hidden: ["git"] },
                  },
                  { status: 200, headers: { etag: '"v3"' } },
                ),
              ),
            );
          }
          if (url.pathname === "/v1/orgs/acme/users/anna%40acme.se/settings") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  orgId: "acme",
                  userId: "anna@acme.se",
                  settings: { language: "en" },
                }),
              ),
            );
          }
          if (url.pathname === "/v1/orgs/acme/secrets") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  secrets: [
                    {
                      id: "sec-1",
                      orgId: "acme",
                      userId: null,
                      name: "OPENAI_API_KEY",
                      kind: "encrypted",
                      providerRef: null,
                      keyVersion: 1,
                      updatedBy: "admin",
                      updatedAt: "2026-01-01T00:00:00.000Z",
                    },
                  ],
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                entries: [
                  {
                    id: "aud-1",
                    orgId: "acme",
                    userId: null,
                    scope: "org_policy",
                    action: "put",
                    key: "policy",
                    actor: "admin",
                    summary: "Updated policy",
                    createdAt: "2026-01-01T00:00:00.000Z",
                  },
                ],
              }),
            ),
          );
        });

        const snapshot = yield* fetchControlPlaneStateEffect(conn, "org").pipe(
          Effect.provideService(HttpClient.HttpClient, mockClient),
        );
        expect(snapshot.policyExists).toBe(true);
        expect(snapshot.draft.organization).toBe("Acme Fastigheter");
        expect(snapshot.draft.baseEtag).toBe('"v3"');
        expect(snapshot.userOverrides).toEqual({ language: "en" });
        expect(snapshot.secrets).toHaveLength(1);
        expect(snapshot.auditEntries).toHaveLength(1);
        expect(requests).toHaveLength(4);
      }),
  );

  effectIt.effect("handles 404 org policy and sends If-None-Match on initial publish", () =>
    Effect.gen(function* () {
      let seenIfNoneMatch: string | undefined;
      const mockClient = HttpClient.make((request) => {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/v1/orgs/acme/policy") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
          );
        }
        if (request.method === "GET" && url.pathname.endsWith("/settings")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ orgId: "acme", userId: "anna@acme.se", settings: {} }),
            ),
          );
        }
        if (request.method === "GET" && url.pathname.endsWith("/secrets")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ secrets: [] })),
          );
        }
        if (request.method === "GET" && url.pathname.endsWith("/audit")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ entries: [] })),
          );
        }
        seenIfNoneMatch = request.headers["if-none-match"];
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              orgId: "acme",
              version: 1,
              etag: '"v1"',
              document: { schemaVersion: 1, organization: "Acme" },
              updatedBy: "admin",
              updatedAt: "2026-01-01T00:00:00.000Z",
            }),
          ),
        );
      });

      const snapshot = yield* fetchControlPlaneStateEffect(conn, "org").pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
      );
      expect(snapshot.policyExists).toBe(false);
      expect(snapshot.draft.baseEtag).toBeNull();

      const message = yield* publishControlPlaneStateEffect({
        conn,
        scope: "org",
        policyDocument: draftToPolicyDocument(snapshot.draft),
        expectedEtag: snapshot.draft.baseEtag,
        userOverrides: {},
      }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));
      expect(seenIfNoneMatch).toBe("*");
      expect(message).toContain("acme");
    }),
  );

  effectIt.effect("saves, deletes secrets, and surfaces API error responses as typed errors", () =>
    Effect.gen(function* () {
      const mockClient = HttpClient.make((request) => {
        if (request.method === "PUT") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                secret: {
                  id: "sec-2",
                  orgId: "acme",
                  userId: null,
                  name: "API_KEY",
                  kind: "encrypted",
                  providerRef: null,
                  keyVersion: 1,
                  updatedBy: "admin",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "Precondition failed" }, { status: 412 }),
          ),
        );
      });

      const saved = yield* saveControlPlaneSecretEffect({
        conn,
        scope: "org",
        name: "API_KEY",
        kind: "encrypted",
        value: "top-secret",
        provider: "",
        reference: "",
      }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));
      expect(saved.name).toBe("API_KEY");

      const deleteErr = yield* deleteControlPlaneSecretEffect({
        conn,
        scope: "org",
        name: "API_KEY",
      }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient), Effect.flip);
      expect(deleteErr).toBeInstanceOf(PolicyControlPlaneRequestError);
      expect(deleteErr.message).toBe("Precondition failed");
    }),
  );

  effectIt.effect(
    "normalizes empty userId to 'default' for user-scoped secret save and delete",
    () =>
      Effect.gen(function* () {
        const seen: Array<{ method: string; url: string; body?: unknown }> = [];
        const mockClient = HttpClient.make((request) => {
          const body =
            request.body._tag === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : undefined;
          seen.push({ method: request.method, url: request.url, body });
          if (request.method === "PUT") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  secret: {
                    id: "sec-user",
                    orgId: "acme",
                    userId: "default",
                    name: "USER_TOKEN",
                    kind: "encrypted",
                    providerRef: null,
                    keyVersion: 1,
                    updatedBy: "admin",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ removed: true })),
          );
        });

        const blankUserConn = { ...conn, userId: "   " };
        yield* saveControlPlaneSecretEffect({
          conn: blankUserConn,
          scope: "user",
          name: "USER_TOKEN",
          kind: "encrypted",
          value: "secret-val",
          provider: "",
          reference: "",
        }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));

        yield* deleteControlPlaneSecretEffect({
          conn: blankUserConn,
          scope: "user",
          name: "USER_TOKEN",
        }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));

        expect(seen[0]?.body).toMatchObject({ userId: "default" });
        expect(seen[1]?.url).toContain("userId=default");
      }),
  );
});
