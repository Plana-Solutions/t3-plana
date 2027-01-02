import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { EnvironmentId } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "../environments/EnvironmentWakeClient.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as SandboxWake from "../environments/SandboxWake.ts";
import { clientApi, hostApi } from "./Api.testkit.ts";

describe("sandbox ensure", () => {
  const ensureAs = (input: {
    readonly isLinked?: (environmentId: string) => boolean;
    readonly deletionPending?: () => boolean;
    readonly orgId?: string | null;
    readonly sandboxWake?: Partial<SandboxWake.SandboxWake["Service"]>;
  }) =>
    Effect.gen(function* () {
      const request = yield* clientApi({
        ...(input.orgId !== null && { orgId: input.orgId ?? "org_acme" }),
        ...(input.deletionPending && { deletionPending: input.deletionPending }),
        ...(input.sandboxWake && { wake: input.sandboxWake }),
        links: {
          getForUser: ({ userId, environmentId }) => {
            expect(userId).toBe("user-1");
            return Effect.succeed(
              input.isLinked?.(environmentId)
                ? ({
                    environmentId,
                    endpoint: { httpBaseUrl: "https://sandbox.example.test/" },
                  } as EnvironmentLinks.RelayLinkedEnvironmentRecord)
                : null,
            );
          },
        },
      });
      // The account comes from the bearer, even when the body names another.
      const response = yield* request("/v1/sandbox/ensure", {
        userId: "user-2",
        linked: true,
        linkGrant: "forged",
      });
      return { status: response.status, body: yield* Effect.promise(() => response.json()) };
    }).pipe(Effect.scoped);

  const recordingEnsureUnlinked = (
    seen: Array<unknown>,
    answer: ReturnType<SandboxWake.SandboxWake["Service"]["ensureUnlinked"]>,
  ): Partial<SandboxWake.SandboxWake["Service"]> => ({
    ensureUnlinked: (request) => {
      seen.push(request);
      return answer;
    },
  });

  it.effect("answers unavailable on a relay without a wake worker", () =>
    Effect.gen(function* () {
      expect(yield* ensureAs({})).toEqual({
        status: 200,
        body: { status: "unavailable" },
      });
    }),
  );

  it.effect("refuses to recreate or wake a sandbox while account deletion is pending", () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      expect(
        yield* ensureAs({
          deletionPending: () => true,
          sandboxWake: recordingEnsureUnlinked(seen, Effect.die("must not ensure")),
        }),
      ).toEqual({ status: 200, body: { status: "unavailable" } });
      expect(
        yield* ensureAs({
          deletionPending: () => true,
          isLinked: (id) => id === environmentId,
          sandboxWake: { awaitReady: () => Effect.die("must not wake") },
        }),
      ).toEqual({ status: 200, body: { status: "unavailable" } });
      expect(seen).toEqual([]);
    }),
  );

  it.effect("ensures the bearer's own sandbox and links it with a grant for its environment", () =>
    Effect.gen(function* () {
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      const seen: Array<unknown> = [];
      const starting = { status: "starting" as const, environmentId };
      expect(
        yield* ensureAs({
          sandboxWake: recordingEnsureUnlinked(seen, Effect.succeed(starting)),
        }),
      ).toEqual({ status: 200, body: starting });
      // A link to some other environment does not count as the sandbox's link.
      expect(
        yield* ensureAs({
          isLinked: (id) => id === "env-laptop",
          sandboxWake: recordingEnsureUnlinked(seen, Effect.succeed(starting)),
        }),
      ).toEqual({ status: 200, body: starting });
      const linkGrant = `grant:user-1:${environmentId}`;
      expect(seen).toEqual([
        { userId: "user-1", orgId: "org_acme", linkGrant },
        { userId: "user-1", orgId: "org_acme", linkGrant },
      ]);
    }),
  );

  it.effect("rejects unlinked sandbox ensure when the Clerk token carries no org_id", () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      const response = yield* ensureAs({
        orgId: null,
        sandboxWake: recordingEnsureUnlinked(seen, Effect.die("must not ensure without orgId")),
      });
      expect(response.status).toBe(401);
      expect(seen).toEqual([]);
    }),
  );

  it.effect("answers ready for a linked sandbox only once its server answers", () =>
    Effect.gen(function* () {
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      const woken: Array<SandboxWake.SandboxWakeTarget> = [];
      const ensureWhile = (readiness: SandboxWake.SandboxReadiness) =>
        ensureAs({
          isLinked: (id) => id === environmentId,
          sandboxWake: {
            awaitReady: (target) =>
              Effect.sync(() => {
                woken.push(target);
                return readiness;
              }),
          },
        });
      expect(yield* ensureWhile({ status: "starting" })).toEqual({
        status: 200,
        body: { status: "starting", environmentId },
      });
      expect(yield* ensureWhile({ status: "ready" })).toEqual({
        status: 200,
        body: { status: "ready", environmentId },
      });
      const failed = yield* ensureWhile({ status: "failed", reason: "timed_out" });
      expect(failed.status).toBe(500);
      expect(woken[0]).toEqual({
        userId: "user-1",
        environmentId,
        httpBaseUrl: "https://sandbox.example.test/",
      });
    }),
  );

  it.effect("checks readiness when provisioning creates the account's link", () =>
    Effect.gen(function* () {
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      let linked = false;
      const response = yield* ensureAs({
        isLinked: (id) => linked && id === environmentId,
        sandboxWake: {
          ensureUnlinked: () =>
            Effect.sync(() => {
              linked = true;
              return { status: "starting" as const, environmentId };
            }),
          awaitReady: (target) => {
            expect(target).toEqual({
              userId: "user-1",
              environmentId,
              httpBaseUrl: "https://sandbox.example.test/",
            });
            return Effect.succeed({ status: "ready" as const });
          },
        },
      });
      expect(response).toEqual({ status: 200, body: { status: "ready", environmentId } });
    }),
  );

  it.effect("does not wake a newly linked sandbox if deletion starts during provisioning", () =>
    Effect.gen(function* () {
      let deleting = false;
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      const response = yield* ensureAs({
        deletionPending: () => deleting,
        isLinked: () => deleting,
        sandboxWake: {
          ensureUnlinked: () =>
            Effect.sync(() => {
              deleting = true;
              return { status: "starting" as const, environmentId };
            }),
          awaitReady: () => Effect.die("must not wake during deletion"),
        },
      });
      expect(response).toEqual({ status: 200, body: { status: "unavailable" } });
    }),
  );

  it.effect("reports a failed ensure as an internal error without its detail", () =>
    Effect.gen(function* () {
      const failed = yield* ensureAs({
        sandboxWake: recordingEnsureUnlinked(
          [],
          Effect.fail(
            new EnvironmentWakeClient.SandboxEnsureError({
              reason: "ensure_failed",
              cause: "daytona quota for org plana",
            }),
          ),
        ),
      });
      expect(failed.status).toBe(500);
      expect(failed.body).toMatchObject({ code: "internal_error", reason: "upstream_unavailable" });
      expect(JSON.stringify(failed.body)).not.toContain("quota");
    }),
  );
});

describe("link with a grant", () => {
  const unsignedJwt = (payload: object) =>
    [{ alg: "EdDSA", typ: "test" }, payload, "sig"]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
  it.effect("allows only live enrollment of the grant's own sandbox before deletion", () =>
    Effect.gen(function* () {
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      const token = unsignedJwt({ sub: "user-1" });
      let deleted = false;
      let spent = false;
      let verified = true;
      let reads = 0;
      const request = yield* hostApi({
        allowCreate: () => Effect.succeed(true),
        deletionPending: () => deleted,
        spent: () => spent,
        verifyLinkChallenge: (input) =>
          Effect.succeed(
            verified && input.token === token && input.userId === "user-1"
              ? {
                  ...input.request,
                  kind: "environment_link_challenge" as const,
                  sub: input.userId,
                  orgId: "org_acme",
                  environmentId,
                  jti: "grant",
                  iat: 100,
                  exp: 400,
                  iss: "relay",
                  aud: "relay",
                }
              : null,
          ),
        policy: (input) =>
          Effect.sync(() => {
            expect(input).toMatchObject({
              userId: "user-1",
              enrollmentOrgId: "org_acme",
              environmentId,
            });
            reads++;
            return {
              _tag: "Loaded" as const,
              document: { schemaVersion: 1 as const, organization: "Acme" },
            };
          }),
      });
      const read = (id: string) =>
        request("/v1/host/enrollment-policy/" + id, undefined, {
          authorization: "Bearer " + token,
        });
      const ok = yield* read(environmentId);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect((yield* read(sandboxEnvironmentIdForUser("user-2"))).status).toBe(401);
      verified = false;
      expect((yield* read(environmentId)).status).toBe(401);
      verified = true;
      spent = true;
      expect((yield* read(environmentId)).status).toBe(401);
      spent = false;
      deleted = true;
      expect((yield* read(environmentId)).status).toBe(401);
      expect(reads).toBe(1);
    }).pipe(Effect.scoped),
  );

  const linkWithGrant = (
    grantFor: string | null,
    linked: Array<string>,
    options: { readonly allowRateLimit?: boolean; readonly clientIp?: string } = {},
  ) =>
    Effect.gen(function* () {
      const seenKeys: string[] = [];
      const request = yield* hostApi({
        allowCreate: (key) =>
          Effect.sync(() => {
            seenKeys.push(key);
            return options.allowRateLimit ?? true;
          }),
        linker: {
          link: ({ userId }) =>
            Effect.sync(() => {
              linked.push(userId);
              return {
                environmentId: EnvironmentId.make("env-sandbox"),
                endpoint: {
                  httpBaseUrl: "https://sandbox.example.test/",
                  wsBaseUrl: "wss://sandbox.example.test/",
                  providerKind: "cloudflare_tunnel" as const,
                },
                endpointRuntime: null,
                environmentCredential: "t3env_credential",
              };
            }),
        },
      });
      // The linker verifies signatures. The handler only reads whom the grant names.
      const challenge = unsignedJwt(
        grantFor === null ? { sub: "user-9" } : { sub: grantFor, environmentId: "env-sandbox" },
      );
      const response = yield* request(
        "/v1/host/environment-links",
        {
          proof: unsignedJwt({ challenge }),
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled: true,
        },
        options.clientIp ? { "cf-connecting-ip": options.clientIp } : {},
      );
      return {
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
        body: yield* Effect.promise(() => response.json()),
        seenKeys,
      };
    }).pipe(Effect.scoped);

  it.effect("links the account the grant names, with no bearer", () =>
    Effect.gen(function* () {
      const linked: Array<string> = [];
      const result = yield* linkWithGrant("user-9", linked);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ cloudUserId: "user-9", environmentId: "env-sandbox" });
      expect(linked).toEqual(["user-9"]);
    }),
  );

  it.effect("refuses a challenge that is no grant before linking anything", () =>
    Effect.gen(function* () {
      const linked: Array<string> = [];
      const result = yield* linkWithGrant(null, linked);
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ reason: "challenge_invalid" });
      expect(linked).toEqual([]);
    }),
  );

  it.effect("rejects rate-limited client IPs before invoking environment linking", () =>
    Effect.gen(function* () {
      const linked: Array<string> = [];
      const result = yield* linkWithGrant("user-9", linked, {
        allowRateLimit: false,
        clientIp: "198.51.100.7",
      });
      expect(result.status).toBe(429);
      expect(result.retryAfter).toBe(
        String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
      );
      expect(result.body).toMatchObject({ code: "host_request_rate_limited" });
      expect(result.seenKeys).toEqual(["198.51.100.7"]);
      expect(linked).toEqual([]);
    }),
  );
});
