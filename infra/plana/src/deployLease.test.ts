// @effect-diagnostics nodeBuiltinImport:off - Exercises real SQLite CAS semantics in tests.
import * as NodeSqlite from "node:sqlite";
import * as CloudflareCredentials from "@distilled.cloud/cloudflare/Credentials";
import * as CloudflareRetry from "@distilled.cloud/cloudflare/Retry";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  DeployLeaseError,
  makeAtomicLeaseStore,
  makeCloudflareD1SqlExecutor,
  mutationLockKey,
  withAcquiredLease,
  type LeaseSqlExecutor,
} from "./deployLease.ts";

const makeSqliteExecutor = (db: NodeSqlite.DatabaseSync): LeaseSqlExecutor => ({
  query: (sql, params) =>
    Effect.try({
      try: () => {
        const stmt = db.prepare(sql);
        const rows = params ? stmt.all(...params) : stmt.all();
        return rows as ReadonlyArray<unknown>;
      },
      catch: (error) =>
        new DeployLeaseError({
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
});

it("mutationLockKey unifies ephemeral preview stages under one lifecycle lock and scopes durable stages per stack", () => {
  assert.equal(mutationLockKey("PlanaPolicy", "pr-66"), "preview:pr-66");
  assert.equal(mutationLockKey("PlanaSandboxWake", "pr-66"), "preview:pr-66");
  assert.equal(mutationLockKey("T3CodeRelay", "pr-66"), "preview:pr-66");
  assert.equal(mutationLockKey("PlanaPolicy", "prod"), "stack:PlanaPolicy:prod");
  assert.equal(mutationLockKey("T3CodeRelay", "prod"), "stack:T3CodeRelay:prod");
  assert.equal(mutationLockKey("PlanaPolicy", "dev"), "stack:PlanaPolicy:dev");
});

it.effect("default SQLite server clock makes mutual exclusion immune to client clock skew", () =>
  Effect.gen(function* () {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    const store = makeAtomicLeaseStore(makeSqliteExecutor(db));
    yield* store.init();

    const lockKey = mutationLockKey("PlanaPolicy", "prod");
    const first = yield* store.acquire({
      lockKey,
      ownerId: "owner-a",
      commitSha: "aaa111",
      breakLease: false,
      ttlMs: 60_000,
    });
    assert.isTrue(first.acquired);

    // Advancing client clock by 2 hours must NOT let a second client take over an active server lease.
    yield* TestClock.adjust("2 hours");
    const skewedClient = yield* store.acquire({
      lockKey,
      ownerId: "owner-b",
      commitSha: "bbb222",
      breakLease: false,
      ttlMs: 60_000,
    });
    assert.isFalse(skewedClient.acquired);
    if (!skewedClient.acquired) {
      assert.equal(skewedClient.holder?.ownerId, "owner-a");
    }
    assert.isTrue((yield* store.checkHeld(lockKey, "owner-a")).held);
    assert.isTrue(yield* store.release(lockKey, "owner-a"));
    db.close();
  }),
);

it.effect(
  "atomic SQLite lease guarantees mutual exclusion, renewal, server-clock expiry takeover, and conditional release",
  () =>
    Effect.gen(function* () {
      const db = new NodeSqlite.DatabaseSync(":memory:");
      let serverClockMs = 1_800_000_000_000;
      db.function("test_now_ms", () => serverClockMs);
      const store = makeAtomicLeaseStore(makeSqliteExecutor(db), {
        serverNowMsSql: "test_now_ms()",
      });
      yield* store.init();

      const lockKey = mutationLockKey("PlanaPolicy", "prod");

      // Concurrent acquisition attempts without breakLease: strictly one wins.
      const [first, second] = yield* Effect.all(
        [
          store.acquire({
            lockKey,
            ownerId: "owner-a",
            commitSha: "aaa111",
            breakLease: false,
            ttlMs: 10_000,
          }),
          store.acquire({
            lockKey,
            ownerId: "owner-b",
            commitSha: "bbb222",
            breakLease: false,
            ttlMs: 10_000,
          }),
        ],
        { concurrency: "unbounded" },
      );
      const winners = [first, second].filter((result) => result.acquired);
      const losers = [first, second].filter((result) => !result.acquired);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 1);
      const winnerId = winners[0]!.acquired ? winners[0]!.lease.ownerId : "";
      const loserId = winnerId === "owner-a" ? "owner-b" : "owner-a";
      assert.equal(losers[0]!.acquired ? "" : losers[0]!.holder?.ownerId, winnerId);

      // Renewal succeeds while lease is active and owned.
      serverClockMs += 5_000;
      const renewed = yield* store.renew(lockKey, winnerId, 10_000);
      assert.isTrue(renewed.held);

      // Explicit --break-lease atomically transfers ownership; prior owner's release cannot clear it.
      const taken = yield* store.acquire({
        lockKey,
        ownerId: loserId,
        commitSha: "ccc333",
        breakLease: true,
        ttlMs: 10_000,
      });
      assert.isTrue(taken.acquired);

      assert.isFalse((yield* store.checkHeld(lockKey, winnerId)).held);
      assert.isFalse((yield* store.renew(lockKey, winnerId, 10_000)).held);
      const staleReleased = yield* store.release(lockKey, winnerId);
      assert.isFalse(staleReleased);
      assert.isTrue((yield* store.checkHeld(lockKey, loserId)).held);

      // Once the server clock passes expiry, a new caller can acquire without breakLease.
      serverClockMs += 11_000;
      const expiredCheck = yield* store.checkHeld(lockKey, loserId);
      assert.isFalse(expiredCheck.held);
      assert.isTrue(expiredCheck.expired);
      assert.isFalse((yield* store.renew(lockKey, loserId, 10_000)).held);

      const afterExpiry = yield* store.acquire({
        lockKey,
        ownerId: "owner-c",
        commitSha: "ddd444",
        breakLease: false,
        ttlMs: 10_000,
      });
      assert.isTrue(afterExpiry.acquired);
      assert.isTrue(yield* store.release(lockKey, "owner-c"));
      assert.isUndefined(yield* store.read(lockKey));

      db.close();
    }),
);

it.effect(
  "withAcquiredLease settles bounded acquisition on interrupt and fences delayed commits from overwriting a later owner",
  () =>
    Effect.gen(function* () {
      const db = new NodeSqlite.DatabaseSync(":memory:");
      const baseStore = makeAtomicLeaseStore(makeSqliteExecutor(db));
      yield* baseStore.init();

      const lockKey = mutationLockKey("PlanaPolicy", "prod");

      // Case 1: Interrupt arrives while acquire is settling -> waits for bounded settle, then releases.
      const committed = yield* Deferred.make<void>();
      const releaseResponse = yield* Deferred.make<void>();
      const settledStore = {
        acquire: (input: Parameters<typeof baseStore.acquire>[0]) =>
          Effect.gen(function* () {
            const result = yield* baseStore.acquire(input);
            yield* Deferred.succeed(committed, undefined);
            yield* Deferred.await(releaseResponse);
            return result;
          }),
        release: baseStore.release,
        cancelAcquisition: baseStore.cancelAcquisition,
      };
      const fiber = yield* Effect.forkChild(
        withAcquiredLease(
          settledStore,
          {
            lockKey,
            ownerId: "owner-interrupted",
            commitSha: "aaa111",
            breakLease: false,
            ttlMs: 60_000,
          },
          () => Effect.void,
          () => Effect.void,
        ),
      );
      yield* Deferred.await(committed);
      assert.equal((yield* baseStore.read(lockKey))?.ownerId, "owner-interrupted");
      const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Deferred.succeed(releaseResponse, undefined);
      yield* Fiber.join(interruptFiber);
      assert.isUndefined(yield* baseStore.read(lockKey));

      // Case 2: Ambiguous timeout on --break-lease fences delayed SQL so it cannot overwrite owner-b.
      const stale = yield* baseStore.acquire({
        lockKey,
        ownerId: "owner-stale",
        commitSha: "000000",
        breakLease: false,
        ttlMs: 60_000,
      });
      assert.isTrue(stale.acquired);

      const hungBreakStore = {
        acquire: () => Effect.never as ReturnType<typeof baseStore.acquire>,
        release: baseStore.release,
        cancelAcquisition: baseStore.cancelAcquisition,
      };
      const breakExitFiber = yield* Effect.forkChild(
        Effect.exit(
          withAcquiredLease(
            hungBreakStore,
            {
              lockKey,
              ownerId: "owner-a-break",
              commitSha: "aaa111",
              breakLease: true,
              ttlMs: 60_000,
              acquireTimeoutMs: 50,
            },
            () => Effect.void,
            () => Effect.void,
          ),
        ),
      );
      yield* TestClock.adjust("100 millis");
      const breakExit = yield* Fiber.join(breakExitFiber);
      assert.equal(breakExit._tag, "Failure");

      // Owner B legitimately takes over after stale owner releases.
      assert.isTrue(yield* baseStore.release(lockKey, "owner-stale"));
      const ownerB = yield* baseStore.acquire({
        lockKey,
        ownerId: "owner-b",
        commitSha: "bbb222",
        breakLease: false,
        ttlMs: 60_000,
      });
      assert.isTrue(ownerB.acquired);

      // Owner A's delayed --break-lease arrives late: fenced by cancellation table AND conditional owner check.
      const lateBreak = yield* baseStore.acquire({
        lockKey,
        ownerId: "owner-a-break",
        commitSha: "aaa111",
        breakLease: true,
        ttlMs: 60_000,
      });
      assert.isFalse(lateBreak.acquired);
      assert.equal((yield* baseStore.read(lockKey))?.ownerId, "owner-b");

      // Case 3: Delayed ordinary acquire after cancellation cannot create an orphaned lease on empty lock.
      assert.isTrue(yield* baseStore.release(lockKey, "owner-b"));
      yield* baseStore.cancelAcquisition(lockKey, "owner-c-delayed");
      const lateOrdinary = yield* baseStore.acquire({
        lockKey,
        ownerId: "owner-c-delayed",
        commitSha: "ccc333",
        breakLease: false,
        ttlMs: 60_000,
      });
      assert.isFalse(lateOrdinary.acquired);
      assert.isUndefined(yield* baseStore.read(lockKey));

      db.close();
    }),
);

it.live(
  "makeCloudflareD1SqlExecutor disables SDK retries on acquisition CAS so a 503 enters cancellation fencing instead of resurrecting a released lease",
  () =>
    Effect.gen(function* () {
      const db = new NodeSqlite.DatabaseSync(":memory:");
      let acquireRequests = 0;
      let readRequests = 0;
      const delayedAcquires: Array<{
        readonly sql: string;
        readonly params: ReadonlyArray<string>;
      }> = [];

      const d1MockHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          const bodyText =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
          const payload = JSON.parse(bodyText) as {
            readonly sql: string;
            readonly params?: ReadonlyArray<string>;
          };
          const params = payload.params ?? [];
          if (payload.sql.includes("INSERT INTO deploy_leases")) {
            acquireRequests += 1;
            if (acquireRequests === 1) {
              // Simulate a 503 where the server received the SQL and commits it late.
              delayedAcquires.push({ sql: payload.sql, params });
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    success: false,
                    errors: [{ code: 10013, message: "D1 temporary 503" }],
                    messages: [],
                    result: null,
                  }),
                  { status: 503, headers: { "content-type": "application/json" } },
                ),
              );
            }
          }
          if (payload.sql.includes("SELECT lock_key")) {
            readRequests += 1;
            if (readRequests === 1) {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    success: false,
                    errors: [{ code: 10013, message: "D1 transient read 503" }],
                    messages: [],
                    result: null,
                  }),
                  { status: 503, headers: { "content-type": "application/json" } },
                ),
              );
            }
          }
          const stmt = db.prepare(payload.sql);
          const rows = params.length > 0 ? stmt.all(...params) : stmt.all();
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                success: true,
                errors: [],
                messages: [],
                result: [{ success: true, results: rows }],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }),
      );

      const d1Context = yield* Layer.build(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, d1MockHttp),
          Layer.succeed(
            CloudflareCredentials.Credentials,
            Effect.succeed(
              CloudflareCredentials.apiTokenCredentials({ apiToken: Redacted.make("test-token") }),
            ),
          ),
          Layer.succeed(CloudflareRetry.Retry, {
            while: (error) =>
              typeof error === "object" &&
              error !== null &&
              "_tag" in error &&
              (error as { readonly _tag: unknown })._tag === "ServiceUnavailable",
            backoff: { baseMs: 1, factor: 1, capMs: 1, maxRetries: 2 },
          }),
        ),
      );

      const store = makeAtomicLeaseStore(
        makeCloudflareD1SqlExecutor({
          accountId: "cf-acct-1",
          databaseId: "d1-lock-db",
          context: d1Context,
        }),
      );
      yield* store.init();

      const lockKey = mutationLockKey("PlanaPolicy", "prod");
      const exit = yield* Effect.exit(
        withAcquiredLease(
          store,
          {
            lockKey,
            ownerId: "owner-503-delayed",
            commitSha: "aaa111",
            breakLease: false,
            ttlMs: 60_000,
          },
          () => Effect.void,
          () => Effect.void,
        ),
      );
      assert.equal(exit._tag, "Failure");
      assert.equal(acquireRequests, 1, "acquisition CAS must not auto-retry on 503");
      assert.equal(delayedAcquires.length, 1);

      // Even if the delayed SQL from the 503 executes later, the cancellation tombstone blocks it.
      const delayed = delayedAcquires[0]!;
      db.prepare(delayed.sql).all(...delayed.params);
      assert.isUndefined(yield* store.read(lockKey));
      assert.equal(readRequests, 2, "read queries must still retry transient 503s");

      db.close();
    }),
);
