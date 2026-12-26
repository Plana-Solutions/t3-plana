import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { postGrantLink } from "./connectGrant.ts";

const makeLinkResponse = () => ({
  ok: true,
  environmentId: EnvironmentId.make("env-1234567890abcdef12345678"),
  cloudUserId: "user_123",
  endpoint: {
    providerKind: "cloudflare_tunnel" as const,
    httpBaseUrl: "https://sandbox.example.com",
    wsBaseUrl: "wss://sandbox.example.com",
  },
  relayIssuer: "https://relay.example.com",
  environmentCredential: "cred-secret",
  cloudMintPublicKey: "pub-key",
  endpointRuntime: {
    providerKind: "cloudflare_tunnel" as const,
    connectorToken: "connector-token",
  },
});

describe("connectGrant.postGrantLink", () => {
  it.effect("posts the grant proof through RelayApi and returns the decoded link", () =>
    Effect.gen(function* () {
      const captured: Array<{ url: string; method: string; body: unknown }> = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          captured.push({
            url: request.url,
            method: request.method,
            body:
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : undefined,
          });
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(makeLinkResponse()), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

      const link = yield* postGrantLink("https://relay.example.com", "proof-jwt").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );

      expect(link.environmentId).toBe("env-1234567890abcdef12345678");
      expect(link.cloudUserId).toBe("user_123");
      expect(captured).toEqual([
        {
          url: "https://relay.example.com/v1/host/environment-links",
          method: "POST",
          body: {
            proof: "proof-jwt",
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          },
        },
      ]);
    }),
  );
});
