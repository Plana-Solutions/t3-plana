import type * as Cloudflare from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Pglite from "@effect/sql-pglite/PgliteClient";
import * as Drizzle from "drizzle-orm/effect-pglite";
import { migrate } from "drizzle-orm/effect-pglite/migrator";
import { relayAccountDeletions } from "../persistence/schema.ts";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "../environments/EnvironmentWakeClient.ts";
import * as SandboxEnsureQueue from "../environments/SandboxEnsureQueue.ts";
import * as SandboxWake from "../environments/SandboxWake.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import * as AccountDeletion from "./AccountDeletion.ts";
import * as AccountEmails from "./AccountEmails.ts";

const signingKey = new TextEncoder().encode("plana-webhook-test-signing-key");
const signingSecret = `whsec_${Base64.encode(signingKey)}`;

const config = {
  planaAccountWebhookSecret: Redacted.make(signingSecret),
  managedEndpointNamespace: "dev",
} as unknown as RelayConfiguration.RelayConfiguration["Service"];

const SIGNED_AT_SECONDS = 1_800_000_000;
const OWN_TUNNEL = "t3coderelay-managedendpoint-dev-0123456789abcdef";

const webhookRequest = Effect.fn(function* (
  event: unknown,
  options: { readonly key?: Uint8Array } = {},
) {
  const body = JSON.stringify(event);
  const id = "msg_test";
  const timestamp = String(SIGNED_AT_SECONDS);
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, options.key ?? signingKey);
  const signature = yield* mac.sign(key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return HttpServerRequest.fromWeb(
    new Request("https://relay.test/v1/webhooks/plana", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${Base64.encode(signature)}`,
      },
      body,
    }),
  );
});

const respond = (request: ReturnType<typeof webhookRequest>) =>
  request.pipe(
    Effect.flatMap(AccountDeletion.handleAccountWebhook),
    Effect.map((response) => response.status),
  );

const deletionLookup = (isDeleted: () => boolean) =>
  Layer.succeed(RelayDb.RelayDb, {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Effect.sync(() => (isDeleted() ? [{ userId: "user_new" }] : [])),
        }),
      }),
    }),
  } as unknown as RelayDb.RelayDb["Service"]);

describe("Plana account webhook", () => {
  it.effect("records a deletion only for a signed user.deleted event", () => {
    const requested: Array<string> = [];
    const revoked: string[] = [];
    let stopped = false;
    return Effect.gen(function* () {
      yield* TestClock.setTime(SIGNED_AT_SECONDS * 1_000);
      const userDeleted = { type: "user.deleted", data: { id: "user_1" } };
      expect(yield* respond(webhookRequest({ type: "future.event", data: {} }))).toBe(204);
      expect(yield* respond(webhookRequest({ type: "member.check", data: {} }))).toBe(400);
      expect(
        yield* respond(
          webhookRequest(userDeleted, { key: new TextEncoder().encode("some-other-signing-key") }),
        ),
      ).toBe(401);
      expect(
        yield* respond(
          webhookRequest({ type: "user.created", data: { id: "user_2", orgId: "org_1" } }),
        ),
      ).toBe(200);
      const removal = { type: "member.removed", data: { id: "user_2", orgId: "org_1" } };
      expect(yield* respond(webhookRequest(removal))).toBe(503);
      expect(revoked).toEqual([]);
      stopped = true;
      expect(yield* respond(webhookRequest(removal))).toBe(200);
      const check = (orgId: string) =>
        respond(webhookRequest({ type: "member.check", data: { id: "user_2", orgId } }));
      expect(yield* check("org_2")).toBe(409);
      expect(yield* check("org_1")).toBe(200);
      expect(revoked).toEqual(["user_2"]);
      expect(requested).toEqual([]);
      expect(yield* respond(webhookRequest(userDeleted))).toBe(200);
      const withUser = {
        type: "user.deleted",
        data: { id: "user_3", email: "primary@example.com" },
      };
      expect(yield* respond(webhookRequest(withUser))).toBe(200);
      expect(requested).toEqual(["user_1", "user_3 primary@example.com"]);
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, config),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(AccountDeletion.AccountDeletion, {
            unlinkSandbox: (userId) => Effect.sync(() => void revoked.push(userId)),
            request: ({ userId, notifyEmail }) =>
              Effect.sync(
                () => void requested.push([userId, notifyEmail].filter(Boolean).join(" ")),
              ),
          }),
          Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          SandboxEnsureQueue.layerNoop,
          deletionLookup(() => false),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(SandboxWake.SandboxWake, {
            canJoin: (_, orgId) => Effect.succeed(orgId === "org_1"),
            changeMembership: ({ removed }) => Effect.succeed(!removed || stopped),
          }),
          SecureRandom.layerWebCrypto,
        ),
      ),
    );
  });
});

describe("Plana account webhook on a relay that runs sandboxes", () => {
  it.effect("queues a new account's sandbox, which the consumer ensures once", () => {
    const queued: Array<unknown> = [];
    const ensured: Array<unknown> = [];
    const outcomes: Array<string> = [];
    const state = { linked: false, ensureFails: false, deleted: false, ready: false };
    const message = (body: unknown): Cloudflare.Queues.Message<unknown> => ({
      id: `msg_${outcomes.length}`,
      body,
      timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
      attempts: 1,
      ack: () => void outcomes.push("ack"),
      retry: () => void outcomes.push("retry"),
    });
    const consume = (body: unknown) => SandboxEnsureQueue.processMessage(message(body));
    return Effect.gen(function* () {
      yield* TestClock.setTime(SIGNED_AT_SECONDS * 1_000);
      // Every Plana account belongs to an organization, so an event without one is malformed.
      const withoutOrg = { type: "user.created", data: { id: "user_no_org" } };
      expect(yield* respond(webhookRequest(withoutOrg))).toBe(400);
      expect(queued).toEqual([]);

      const created = { type: "user.created", data: { id: "user_new", orgId: "org_acme" } };
      expect(yield* respond(webhookRequest(created))).toBe(200);
      expect(queued).toEqual([{ userId: "user_new", orgId: "org_acme" }]);

      // The sandbox is the account's own, so it links with a grant for its environment alone.
      yield* consume(queued[0]);
      expect(ensured).toEqual([
        {
          userId: "user_new",
          orgId: "org_acme",
          linkGrant: `grant:user_new:${sandboxEnvironmentIdForUser("user_new")}`,
        },
      ]);
      expect(outcomes).toEqual(["ack"]);

      const wake = respond(webhookRequest({ type: "sandbox.wake", data: { id: "user_new" } }));
      expect(yield* wake).toBe(503);
      expect(ensured).toHaveLength(1);
      // A failed ensure goes back to the queue, which retries it and then dead-letters it.
      state.ensureFails = true;
      yield* consume(queued[0]);
      expect(outcomes).toEqual(["ack", "retry"]);

      // Once the app has linked the sandbox, a late delivery has nothing to do.
      state.linked = true;
      expect(yield* wake).toBe(202);
      state.ready = true;
      expect(yield* wake).toBe(200);
      yield* consume(queued[0]);
      expect(ensured).toHaveLength(2);
      expect(outcomes).toEqual(["ack", "retry", "ack"]);

      // A job that outlives its account's deletion creates nothing.
      state.linked = false;
      state.deleted = true;
      yield* consume(queued[0]);
      expect(ensured).toHaveLength(2);
      expect(outcomes).toEqual(["ack", "retry", "ack", "ack"]);

      // A body that never decodes is dropped, not retried.
      yield* consume({ userId: "" });
      expect(ensured).toHaveLength(2);
      expect(outcomes).toEqual(["ack", "retry", "ack", "ack", "ack"]);
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, config),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(AccountDeletion.AccountDeletion, {}),
          deletionLookup(() => state.deleted),
          Layer.succeed(SandboxEnsureQueue.SandboxEnsureQueue, {
            send: (job) => Effect.sync(() => void queued.push(job)),
          }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {
            getForUser: ({ userId, environmentId }) =>
              Effect.sync(() => {
                expect(environmentId).toBe(sandboxEnvironmentIdForUser(userId));
                return state.linked
                  ? ({
                      environmentId,
                      endpoint: { httpBaseUrl: "https://owner.example" },
                    } as EnvironmentLinks.RelayLinkedEnvironmentRecord)
                  : null;
              }),
          }),
          Layer.mock(RelayTokens.RelayTokens, {
            resolveDpopAccessTokenScopes: () => null,
            issueLinkChallenge: ({ userId, environmentId }) =>
              Effect.succeed(`grant:${userId}:${environmentId}`),
          }),
          Layer.mock(SandboxWake.SandboxWake, {
            changeMembership: () => Effect.succeed(true),
            awaitReady: (target, wait) => {
              expect(Duration.toMillis(wait)).toBeLessThan(9_000);
              expect(target.userId).toBe("user_new");
              return Effect.succeed(
                state.ready ? { status: "ready" as const } : { status: "starting" as const },
              );
            },
            ensureUnlinked: (request) =>
              Effect.suspend(() => {
                ensured.push(request);
                return state.ensureFails
                  ? Effect.fail(
                      new EnvironmentWakeClient.SandboxEnsureError({ reason: "timed_out" }),
                    )
                  : Effect.succeed({
                      status: "starting" as const,
                      environmentId: sandboxEnvironmentIdForUser("user_new"),
                    });
              }),
          }),
          Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
        ),
      ),
    );
  });
});

const deletionFixture = Effect.gen(function* () {
  const calls: string[] = [];
  const db = yield* Drizzle.make().pipe(
    Effect.provide([
      Drizzle.DefaultServices,
      Drizzle.EffectLogger.layerFromDrizzle({
        logQuery(query) {
          if (query.includes("pg_advisory_xact_lock")) {
            expect(query).toContain('order by environment_id collate "C"');
            calls.push("lock identities");
          }
          if (query.includes('delete from "relay_environment_credentials"'))
            calls.push("clean identities");
          if (query.startsWith('delete from "relay_environment_links"')) calls.push("delete links");
        },
      }),
    ]),
  );
  const path = yield* Path.Path;
  yield* migrate(db, {
    migrationsFolder: yield* path.fromFileUrl(
      new URL("../../migrations/postgres", import.meta.url),
    ),
  });
  const sql = db.$client;
  const dependencies = Layer.mergeAll(
    Layer.mock(AccountEmails.AccountEmails, {
      sendDeletionNotice: ({ to }) =>
        to.startsWith("bounce")
          ? Effect.fail(new AccountEmails.AccountEmailFailed({ cause: new Error("rejected") }))
          : Effect.sync(() => void calls.push(`notice ${to}`)),
    }),
    Layer.succeed(RelayDb.RelayDb, db as unknown as RelayDb.RelayDb["Service"]),
    Layer.succeed(RelayDb.RelayTransactions, { withTransaction: sql.withTransaction }),
    Layer.succeed(RelayConfiguration.RelayConfiguration, config),
    Layer.mock(T3ChatAccounts.T3ChatAccounts, {
      available: true,
      getLink: () => Effect.succeed({} as never),
      unlink: ({ userId }) =>
        userId === "user_broken"
          ? Effect.fail(
              new T3ChatAccounts.T3ChatRequestFailed({
                operation: "unlink",
                cause: new Error("unavailable"),
              }),
            )
          : Effect.sync(() => void calls.push(`unlink-t3chat ${userId}`)),
    }),
    Layer.mock(EnvironmentLinks.EnvironmentLinks, {
      getForUser: () => Effect.succeed(null),
    }),
    Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
    Layer.mock(EnvironmentWakeClient.EnvironmentWakeClient, {
      deleteSandbox: ({ userId }) =>
        userId === "user_pending" || userId === "user_stuck"
          ? Effect.fail(new EnvironmentWakeClient.SandboxEnsureError({ reason: "delete_pending" }))
          : Effect.sync(() => void calls.push(`delete-sandbox ${userId}`)),
    }),
    Layer.mock(SandboxWake.SandboxWake, {
      clear: (userId) => Effect.sync(() => void calls.push(`clear-sandbox-wake ${userId}`)),
    }),
    Layer.mock(HookInbox.HookInbox, {
      clear: ({ endpointKey }) => Effect.sync(() => void calls.push(`clear ${endpointKey}`)),
    }),
    Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {
      prepareDeprovision: () => Effect.succeed(null),
      deprovision: ({ userId, environmentId }) =>
        Effect.gen(function* () {
          calls.push(`deprovision ${environmentId}`);
          yield* sql`DELETE FROM relay_managed_endpoint_allocations WHERE user_id=${userId} AND environment_id=${environmentId}`;
          // Another link committed after the initial read, before the deletion transaction.
          if (userId === "racing") {
            yield* sql`UPDATE relay_environment_links SET environment_public_key='new' WHERE user_id='racing'`;
          }
          return true;
        }).pipe(Effect.orDie),
    }),
  );
  const accounts = yield* AccountDeletion.AccountDeletion.pipe(
    Effect.provide(AccountDeletion.layer.pipe(Layer.provide(dependencies))),
  );
  return { accounts, db, sql, calls };
});

it.layer(Layer.merge(Pglite.layer({}), NodePath.layer), { buildPerTest: true })(
  "AccountDeletion",
  (it) => {
    it.effect(
      "tears down tunnels, locks each environment identity before deleting its rows, then deletes the sandbox",
      () =>
        Effect.gen(function* () {
          const { accounts, sql, calls } = yield* deletionFixture;
          // Two accounts share key b, but use different keys for the same environment ID 'own'.
          yield* sql`INSERT INTO relay_environment_links
            (user_id, environment_id, environment_public_key, endpoint_http_base_url, endpoint_ws_base_url, endpoint_provider_kind, created_at, updated_at)
            SELECT u, e, k, 'https://e', 'wss://e', 'cloudflare_tunnel', 'now', 'now'
            FROM (VALUES ('owner','shared','b'), ('owner','own','a'), ('other','shared','b'),
                         ('other','own','other-key'), ('racing','changed','old')) links(u,e,k)`;
          yield* sql`INSERT INTO relay_managed_endpoint_allocations
            (user_id,environment_id,hostname,tunnel_name,created_at,updated_at)
            VALUES ('owner','own','e',${OWN_TUNNEL},'now','now')`;
          yield* sql`INSERT INTO relay_environment_credentials
            (credential_id,environment_id,environment_public_key,credential_hash,created_at,updated_at)
            SELECT DISTINCT environment_public_key,environment_id,environment_public_key,environment_public_key,'now','now'
            FROM relay_environment_links`;
          yield* sql`INSERT INTO relay_agent_activity_rows
            (environment_id,environment_public_key,thread_id,state_json,created_at,updated_at)
            SELECT environment_id,environment_public_key,'thread','{}','now','now' FROM relay_environment_credentials`;

          yield* accounts.deleteAccount({ userId: "owner" });
          expect(calls.filter((call) => call.startsWith("deprovision")).sort()).toEqual([
            "deprovision own",
            "deprovision shared",
          ]);
          expect(calls.filter((call) => !call.startsWith("deprovision"))).toEqual([
            "clear 0123456789abcdef",
            "lock identities",
            "delete links",
            "clean identities",
            "unlink-t3chat owner",
            "delete-sandbox owner",
            "clear-sandbox-wake owner",
          ]);
          expect(
            yield* sql`SELECT environment_id FROM relay_environment_links WHERE user_id='owner'`,
          ).toEqual([]);
          for (const table of ["relay_environment_credentials", "relay_agent_activity_rows"]) {
            expect(
              yield* sql`SELECT environment_public_key FROM ${sql(table)} ORDER BY environment_public_key`,
            ).toEqual([
              { environment_public_key: "b" },
              { environment_public_key: "old" },
              { environment_public_key: "other-key" },
            ]);
          }
          const failure = yield* Effect.flip(accounts.deleteAccount({ userId: "racing" }));
          expect(failure.stage).toBe("delete-rows");
          expect(
            yield* sql`SELECT environment_public_key FROM relay_environment_links WHERE user_id='racing'`,
          ).toEqual([{ environment_public_key: "new" }]);
          expect(calls).not.toContain("delete-sandbox racing");
        }),
    );

    it.effect("keeps retrying a deletion until a pass succeeds after relay tokens expire", () =>
      Effect.gen(function* () {
        const { accounts, db, sql, calls } = yield* deletionFixture;
        const now = "2026-11-24T12:00:00.000Z";
        const old = "2026-11-24T11:00:00.000Z";
        const recent = "2026-11-24T11:59:00.000Z";
        yield* TestClock.setTime(Date.parse(now));
        yield* db.insert(relayAccountDeletions).values([
          { userId: "user_settled", requestedAt: old },
          { userId: "user_fresh", requestedAt: recent },
          { userId: "user_broken", requestedAt: old, attempts: 2 },
          { userId: "user_pending", requestedAt: recent },
          { userId: "user_stuck", requestedAt: old },
        ]);
        yield* sql`INSERT INTO relay_mobile_devices (user_id,device_id,platform,preferences_json,created_at,updated_at)
          VALUES ('user_fresh','phone','ios','{}',${now},${now})`;
        expect(yield* accounts.processPending).toEqual({ completed: 1, failed: 2 });
        expect(yield* sql`SELECT user_id FROM relay_mobile_devices`).toEqual([]);
        expect(calls).toContain("delete-sandbox user_fresh");
        expect(
          yield* sql`SELECT user_id,attempts,completed_at FROM relay_account_deletions ORDER BY user_id`,
        ).toEqual([
          { user_id: "user_broken", attempts: 3, completed_at: null },
          { user_id: "user_fresh", attempts: 0, completed_at: null },
          { user_id: "user_pending", attempts: 0, completed_at: null },
          { user_id: "user_settled", attempts: 0, completed_at: now },
          { user_id: "user_stuck", attempts: 1, completed_at: null },
        ]);
      }),
    );

    it.effect(
      "sends each deletion notice once, marks failures for retry, and gives up after a day",
      () =>
        Effect.gen(function* () {
          const { accounts, db, sql, calls } = yield* deletionFixture;
          const now = "2026-11-24T12:00:00.000Z";
          const recent = "2026-11-24T11:30:00.000Z";
          const old = "2026-11-23T12:00:00.000Z";
          yield* TestClock.setTime(Date.parse(now));
          yield* db.insert(relayAccountDeletions).values([
            {
              userId: "done",
              requestedAt: old,
              completedAt: recent,
              notifyEmail: "done@example.com",
            },
            {
              userId: "bounce",
              requestedAt: old,
              completedAt: recent,
              notifyEmail: "bounce@example.com",
            },
            {
              userId: "expired",
              requestedAt: old,
              completedAt: old,
              notifyEmail: "late@example.com",
            },
          ]);
          yield* accounts.processPending;
          yield* accounts.processPending;
          expect(calls).toEqual(["notice done@example.com"]);
          expect(
            yield* sql`SELECT user_id,notify_email,notify_failed_at FROM relay_account_deletions ORDER BY user_id`,
          ).toEqual([
            { user_id: "bounce", notify_email: "bounce@example.com", notify_failed_at: now },
            { user_id: "done", notify_email: null, notify_failed_at: null },
            { user_id: "expired", notify_email: null, notify_failed_at: null },
          ]);
        }),
    );
  },
);
