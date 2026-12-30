import { describe, expect, it } from "@effect/vitest";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { verifyPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";

const SIGNING_KEY = Redacted.make("relay-policy-test-signing-key");

describe("RelayPolicyProxy", () => {
  it.effect("reads the selected organization only when membership leaves a choice", () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const resolve = RelayPolicyProxy.makeOrgResolver(
        (userId) =>
          Effect.succeed({
            organizationIds: userId === "none" ? [] : userId === "single" ? ["a"] : ["a", "b"],
          }),
        (userId) => {
          reads.push(userId);
          return Effect.succeed(userId === "valid" ? "b" : "former");
        },
      );
      expect(yield* resolve("none")).toBeNull();
      expect(yield* resolve("single")).toBe("a");
      expect(reads).toEqual([]);
      expect(yield* resolve("valid")).toBe("b");
      expect(yield* resolve("stale")).toBe("a");
      expect(reads).toEqual(["valid", "stale"]);
    }),
  );

  it.effect(
    "resolves user -> orgId, mints org-scoped HMAC token, forwards If-None-Match/ETag/304, and isolates tenants",
    () =>
      Effect.gen(function* () {
        const seenRequests: Array<{
          readonly url: string;
          readonly authorization: string | undefined;
          readonly ifNoneMatch: string | undefined;
          readonly traces: string | undefined;
          readonly history: string | undefined;
          readonly lockedModel: string | undefined;
        }> = [];
        let orgForUser = "org_alpha";
        let resolveCalls = 0;

        const policyClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const auth = request.headers.authorization;
            const ifNoneMatch = request.headers["if-none-match"];
            seenRequests.push({
              url: request.url,
              authorization: auth,
              ifNoneMatch,
              traces: request.headers["x-t3-agent-traces"],
              history: request.headers["x-t3-trace-history"],
              lockedModel: request.headers["x-t3-locked-model"],
            });

            const bearer = auth?.replace(/^Bearer\s+/u, "") ?? "";
            const verified = yield* verifyPolicyReadToken(SIGNING_KEY, bearer);
            expect(verified).toEqual({ orgId: orgForUser, userId: "user_1" });

            if (ifNoneMatch === '"etag-v1"') {
              return HttpClientResponse.fromWeb(
                request,
                new Response(null, {
                  status: 304,
                  headers: { etag: '"etag-v1"', "x-plana-reporting-id": "d".repeat(64) },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { schemaVersion: 1, organization: orgForUser },
                { headers: { etag: '"etag-v1"' } },
              ),
            );
          }),
        );

        const projectToken = "phc_0123456789abcdef";
        const analytics = {
          projectToken,
          userId: hashTelemetryId("plana:user:user_1"),
          organizationId: hashTelemetryId("plana:org:org_alpha"),
        };
        const proxy = RelayPolicyProxy.makeLive({
          projectToken: Redacted.make(projectToken),
          surveyId: " malformed ",
          policySigningKey: SIGNING_KEY,
          policyBaseUrl: "http://plana-policy/",
          policyClient,
          resolveOrgId: () =>
            Effect.sync(() => {
              resolveCalls += 1;
              return orgForUser;
            }),
        });

        // Initial load returns document + ETag.
        const first = yield* proxy.getForUser({ userId: "user_1", agentTraces: true });
        expect(seenRequests[0]?.traces).toBe("1");
        expect(seenRequests[0]?.history).toBeUndefined();
        expect(seenRequests[0]?.lockedModel).toBeUndefined();
        expect(first).toEqual({
          analytics,
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_alpha" },
          etag: '"etag-v1"',
        });
        expect(seenRequests[0]?.url).toBe("http://plana-policy/v1/orgs/org_alpha/policy");

        // Matching If-None-Match returns 304 NotModified without re-querying org membership within TTL.
        const second = yield* proxy.getForUser({
          userId: "user_1",
          ifNoneMatch: '"etag-v1"',
          agentTraces: true,
          traceHistory: true,
          supportsLockedModel: true,
        });
        expect(seenRequests[1]?.history).toBe("1");
        expect(seenRequests[1]?.lockedModel).toBe("1");
        expect(second).toEqual({
          analytics: { ...analytics, reportingId: "d".repeat(64) },
          _tag: "NotModified",
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(1);

        // After TTL expires, org switch applies live on the next poll.
        orgForUser = "org_beta";
        yield* TestClock.adjust("31 seconds");
        const third = yield* proxy.getForUser({ userId: "user_1" });
        expect(third).toEqual({
          analytics: { ...analytics, organizationId: hashTelemetryId("plana:org:org_beta") },
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_beta" },
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(2);
        expect(seenRequests[2]?.traces).toBeUndefined();
        expect(seenRequests[2]?.url).toBe("http://plana-policy/v1/orgs/org_beta/policy");
        // Explicit invalidation forces immediate org re-resolution before TTL expiry.
        orgForUser = "org_gamma";
        yield* proxy.invalidate("user_1");
        const fourth = yield* proxy.getForUser({ userId: "user_1" });
        expect(fourth).toEqual({
          analytics: { ...analytics, organizationId: hashTelemetryId("plana:org:org_gamma") },
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_gamma" },
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(3);
        expect(seenRequests[3]?.url).toBe("http://plana-policy/v1/orgs/org_gamma/policy");
      }),
  );

  it.effect("allows inspection only on an explicit yes from the policy service", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly url: string; readonly authorization: string | undefined }> = [];
      const canInspect = (respond: () => Effect.Effect<Response>) =>
        RelayPolicyProxy.makeLive({
          policySigningKey: SIGNING_KEY,
          policyBaseUrl: "http://plana-policy/",
          policyClient: HttpClient.make((request) => {
            seen.push({ url: request.url, authorization: request.headers.authorization });
            return respond().pipe(
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            );
          }),
          resolveOrgId: () => Effect.die("inspection does not depend on an organization"),
        }).canInspect("user 1");
      const answer = (body: unknown, status = 200) =>
        canInspect(() => Effect.sync(() => Response.json(body, { status })));

      expect(yield* answer({ inspect: true })).toBe(true);
      expect(seen[0]).toEqual({
        url: "http://plana-policy/v1/internal/users/user%201/inspection",
        authorization: `Bearer ${Redacted.value(SIGNING_KEY)}`,
      });
      expect(yield* answer({ inspect: false })).toBe(false);
      expect(yield* answer({ inspect: "true" })).toBe(false);
      expect(yield* answer({ inspect: true }, 401)).toBe(false);
      expect(yield* answer({ inspect: true }, 404)).toBe(false);
      expect(yield* canInspect(() => Effect.die("binding failed"))).toBe(false);

      const slow = yield* canInspect(() => Effect.never).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(slow)).toBe(false);
    }),
  );

  it.effect("returns NotFound when user has no organization membership", () =>
    Effect.gen(function* () {
      const proxy = RelayPolicyProxy.makeLive({
        policySigningKey: SIGNING_KEY,
        policyBaseUrl: "http://plana-policy/",
        policyClient: HttpClient.make(() => Effect.die("should not call policy service")),
        resolveOrgId: () => Effect.succeed(null),
      });
      expect(yield* proxy.getForUser({ userId: "user_unassigned" })).toEqual({ _tag: "NotFound" });
    }),
  );
});
