import { describe, expect, it } from "@effect/vitest";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentId } from "@t3tools/contracts";
import { RelayApi, RelayClientAuth, RelayClientPrincipal } from "@t3tools/contracts/relay";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";

import * as RelayHttpApi from "./Api.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "../environments/EnvironmentWakeClient.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as SandboxWake from "../environments/SandboxWake.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";

const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "apns-team",
    keyId: "apns-key",
    privateKey: Redacted.make("apns-private-key"),
    bundleId: "com.example.t3",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: "pk_test_test",
  planaAuthIssuer: "https://dashboard.plana.test",
  planaAuthAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-secret"),
  cloudMintPrivateKey: Redacted.make("cloud-mint-private-key"),
  cloudMintPublicKey: "cloud-mint-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};

describe("sandbox ensure", () => {
  const ensureAs = (input: {
    readonly isLinked?: (environmentId: string) => boolean;
    readonly deletionPending?: () => boolean;
    readonly orgId?: string | null;
    readonly sandboxWake?: Partial<SandboxWake.SandboxWake["Service"]>;
  }) => {
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, {
            resolveDpopAccessTokenScopes: () => null,
            issueLinkChallenge: ({ userId, environmentId }) =>
              Effect.succeed(`grant:${userId}:${environmentId}`),
          }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {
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
          }),
          Layer.succeed(RelayDb.RelayDb, {
            select: () => ({
              from: () => ({
                where: () => ({
                  limit: () =>
                    Effect.sync(() => (input.deletionPending?.() ? [{ userId: "user-1" }] : [])),
                }),
              }),
            }),
          } as unknown as RelayDb.RelayDb["Service"]),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
          Layer.succeed(SandboxWake.SandboxWake, {
            awaitReady:
              input.sandboxWake?.awaitReady ?? (() => Effect.die("unexpected sandbox wake")),
            ensureUnlinked:
              input.sandboxWake?.ensureUnlinked ??
              (() => Effect.succeed({ status: "unavailable" as const })),
            canJoin: () => Effect.succeed(true),
            changeMembership: () => Effect.succeed(true),
            clear: input.sandboxWake?.clear ?? (() => Effect.void),
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
              ...(input.orgId === null ? {} : { orgId: input.orgId ?? "org_acme" }),
            }),
        }),
      ),
    );
    return Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(layerHandlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      (app) => Effect.promise(() => app.dispose()),
    ).pipe(
      Effect.flatMap((app) =>
        Effect.promise(() =>
          app.handler(
            new Request("https://relay.example.test/v1/sandbox/ensure", {
              method: "POST",
              headers: { authorization: "Bearer test-token", "content-type": "application/json" },
              // The account is the bearer's; a body naming another changes nothing.
              body: JSON.stringify({ userId: "user-2", linked: true, linkGrant: "forged" }),
            }),
          ),
        ),
      ),
      Effect.flatMap((response) =>
        Effect.promise(async () => ({ status: response.status, body: await response.json() })),
      ),
      Effect.scoped,
    );
  };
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
  const linkWithGrant = (
    grantFor: string | null,
    linked: Array<string>,
    options: { readonly allowRateLimit?: boolean; readonly clientIp?: string } = {},
  ) => {
    const seenKeys: Array<string> = [];
    const layerHandlers = RelayHttpApi.layerHostEnrollmentApi.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          Layer.mock(HostRequests.HostRequests, {}),
          Layer.succeed(HostRequests.HostRequestRateLimiter, {
            allowCreate: (key) =>
              Effect.sync(() => {
                seenKeys.push(key);
                return options.allowRateLimit ?? true;
              }),
          }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {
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
          }),
        ),
      ),
    );
    return Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.hostEnrollment)).pipe(
            Layer.provide(layerHandlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      (app) => Effect.promise(() => app.dispose()),
    ).pipe(
      Effect.flatMap((app) =>
        Effect.promise(async () => {
          const response = await app.handler(
            new Request("https://relay.example.test/v1/host/environment-links", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(options.clientIp ? { "cf-connecting-ip": options.clientIp } : {}),
              },
              body: JSON.stringify({
                // The linker verifies both signatures; the handler only reads whom the grant names.
                proof: unsignedJwt({
                  challenge: unsignedJwt(
                    grantFor === null
                      ? { sub: "user-9" }
                      : { sub: grantFor, environmentId: "env-sandbox" },
                  ),
                }),
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
                managedTunnelsEnabled: true,
              }),
            }),
          );
          return {
            status: response.status,
            retryAfter: response.headers.get("retry-after"),
            body: await response.json(),
            seenKeys,
          };
        }),
      ),
      Effect.scoped,
    );
  };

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
