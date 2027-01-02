import { describe, expect, it } from "@effect/vitest";
import { verifyPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";

const SIGNING_KEY = Redacted.make("relay-policy-test-signing-key");

describe("RelayPolicyProxy", () => {
  it.effect(
    "resolves user -> orgId, mints org-scoped HMAC token, forwards If-None-Match/ETag/304, and isolates tenants",
    () =>
      Effect.gen(function* () {
        const seenRequests: Array<HttpClientRequest.HttpClientRequest> = [];
        let orgForUser = "org_alpha";
        let resolveCalls = 0;

        const policyClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const auth = request.headers.authorization;
            const ifNoneMatch = request.headers["if-none-match"];
            seenRequests.push(request);

            const bearer = auth?.replace(/^Bearer\s+/u, "") ?? "";
            const verified = yield* verifyPolicyReadToken(SIGNING_KEY, bearer);
            expect(verified).toEqual({
              orgId: orgForUser,
              userId: "user_1",
              environmentId: "env-laptop",
            });

            if (ifNoneMatch === '"etag-v1"') {
              return HttpClientResponse.fromWeb(
                request,
                new Response(null, {
                  status: 304,
                  headers: {
                    etag: '"etag-v1"',
                    "x-policy-version": "1",
                  },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { schemaVersion: 1, organization: orgForUser },
                {
                  headers: {
                    etag: '"etag-v1"',
                    "x-policy-version": "1",
                    "cache-control": "no-cache",
                  },
                },
              ),
            );
          }),
        );

        const proxy = yield* RelayPolicyProxy.makeLive({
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
        const first = yield* proxy.getForUser({ userId: "user_1", environmentId: "env-laptop" });
        expect(seenRequests[0]?.headers["x-t3-locked-model"]).toBeUndefined();
        expect(first).toEqual({
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_alpha" },
          etag: '"etag-v1"',
        });
        expect(seenRequests[0]?.url).toBe("http://plana-policy/v1/orgs/org_alpha/policy");

        // Matching If-None-Match returns 304 NotModified without re-querying org membership within TTL.
        const second = yield* proxy.getForUser({
          userId: "user_1",
          environmentId: "env-laptop",
          ifNoneMatch: '"etag-v1"',
          supportsLockedModel: true,
        });
        expect(seenRequests[1]?.headers["x-t3-locked-model"]).toBe("1");
        expect(second).toEqual({
          _tag: "NotModified",
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(1);

        // After TTL expires, org switch applies live on the next poll.
        orgForUser = "org_beta";
        yield* TestClock.adjust("31 seconds");
        const third = yield* proxy.getForUser({ userId: "user_1", environmentId: "env-laptop" });
        expect(third).toEqual({
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_beta" },
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(2);
        expect(seenRequests[2]?.headers["x-t3-agent-traces"]).toBeUndefined();
        expect(seenRequests[2]?.url).toBe("http://plana-policy/v1/orgs/org_beta/policy");
        // Explicit invalidation forces immediate org re-resolution before TTL expiry.
        orgForUser = "org_gamma";
        yield* proxy.invalidate("user_1");
        const fourth = yield* proxy.getForUser({ userId: "user_1", environmentId: "env-laptop" });
        expect(fourth).toEqual({
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_gamma" },
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(3);
        orgForUser = "org_delta";
        expect(
          yield* proxy.getForUser({
            userId: "user_1",
            environmentId: "env-laptop",
            enrollmentOrgId: "org_gamma",
          }),
        ).toEqual({ _tag: "NotFound" });
        expect(seenRequests).toHaveLength(4);
        expect(
          yield* proxy.getForUser({
            userId: "user_1",
            environmentId: "env-laptop",
            enrollmentOrgId: "org_delta",
          }),
        ).toMatchObject({ _tag: "Loaded", document: { organization: "org_delta" } });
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
        }).pipe(Effect.flatMap((proxy) => proxy.canInspect("user 1")));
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

  it.effect("ignores ambiguous or contradictory organization memberships", () =>
    Effect.gen(function* () {
      const membership = { id: "member", organizationId: "acme", joinedAt: 1 };
      const resolve = (organizationIds: string[]) =>
        RelayPolicyProxy.makeOrgMembershipsResolver({
          policySigningKey: SIGNING_KEY,
          policyBaseUrl: "http://plana-policy/",
          policyClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ organizationIds, membership })),
            ),
          ),
        })("user_1");

      expect(yield* resolve(["acme"])).toEqual({ organizationIds: ["acme"], membership });
      expect(yield* resolve(["acme", "other"])).toEqual({ organizationIds: [] });
      expect(yield* resolve(["other"])).toEqual({ organizationIds: [] });
    }),
  );

  it.effect("returns NotFound when user has no organization membership", () =>
    Effect.gen(function* () {
      const proxy = yield* RelayPolicyProxy.makeLive({
        policySigningKey: SIGNING_KEY,
        policyBaseUrl: "http://plana-policy/",
        policyClient: HttpClient.make(() => Effect.die("should not call policy service")),
        resolveOrgId: () => Effect.succeed(null),
      });
      expect(
        yield* proxy.getForUser({ userId: "user_unassigned", environmentId: "env-laptop" }),
      ).toEqual({ _tag: "NotFound" });
    }),
  );
});
