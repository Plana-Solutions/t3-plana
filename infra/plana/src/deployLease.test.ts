// @effect-diagnostics nodeBuiltinImport:off - Exercises real SQLite CAS semantics in tests.
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  DeployLeaseError,
  makeAtomicLeaseStore,
  mutationLockKey,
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

it.effect(
  "atomic SQLite lease guarantees mutual exclusion, renewal, expiry takeover, and conditional release",
  () =>
    Effect.gen(function* () {
      const db = new NodeSqlite.DatabaseSync(":memory:");
      const store = makeAtomicLeaseStore(makeSqliteExecutor(db));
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
      yield* TestClock.adjust("5 seconds");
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

      // Once expired, a new caller can acquire without breakLease.
      yield* TestClock.adjust("11 seconds");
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
