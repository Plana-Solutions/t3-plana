// @effect-diagnostics nodeBuiltinImport:off - Exercises real SQLite CAS semantics in tests.
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  DeployLeaseError,
  makeAtomicLeaseStore,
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
  "withAcquiredLease releases the owner's row when interrupted after D1 commit but before response returns",
  () =>
    Effect.gen(function* () {
      const db = new NodeSqlite.DatabaseSync(":memory:");
      const baseStore = makeAtomicLeaseStore(makeSqliteExecutor(db));
      yield* baseStore.init();

      const lockKey = mutationLockKey("PlanaPolicy", "prod");
      const committed = yield* Deferred.make<void>();
      const holdResponse = yield* Deferred.make<void>();

      const delayedAcquireStore = {
        acquire: (input: Parameters<typeof baseStore.acquire>[0]) =>
          Effect.gen(function* () {
            const result = yield* baseStore.acquire(input);
            yield* Deferred.succeed(committed, undefined);
            yield* Deferred.await(holdResponse);
            return result;
          }),
        release: baseStore.release,
      };

      const fiber = yield* Effect.forkChild(
        withAcquiredLease(
          delayedAcquireStore,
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

      // Wait until SQLite has committed the row, then interrupt before the response arrives.
      yield* Deferred.await(committed);
      assert.equal((yield* baseStore.read(lockKey))?.ownerId, "owner-interrupted");
      yield* Fiber.interrupt(fiber);

      // Uninterruptible owner-conditional cleanup must have deleted the orphaned row.
      assert.isUndefined(yield* baseStore.read(lockKey));
      db.close();
    }),
);
