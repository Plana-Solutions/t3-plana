import type { SandboxBootPhase } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  runSandboxBoot,
  SandboxBootStepError,
  type SandboxBootConfig,
  type SandboxBootDeps,
} from "./sandboxBoot.ts";

const BASE_CONFIG: SandboxBootConfig = {
  stateDir: "/tmp/test-t3-userdata",
  statusPath: "/tmp/t3-sandbox-boot-test.json",
  serverArgs: ["--port", "3773"],
  serverPort: 3773,
  backupToken: "backup-token",
  backupCredentialsUrl: "https://backup.example.test/",
};

const offline = Effect.fail(
  new SandboxBootStepError({ reason: "backup_credentials_failed", detail: "offline" }),
);

const makeDeps = Effect.fn("SandboxBootTest.makeDeps")(function* (
  overrides: Partial<SandboxBootDeps> = {},
) {
  const phases = yield* Ref.make<ReadonlyArray<SandboxBootPhase>>([]);
  const commands = yield* Ref.make<ReadonlyArray<string>>([]);
  const restoreCount = yield* Ref.make(0);
  const syncCount = yield* Ref.make(0);
  const shutdown = yield* Deferred.make<void>();
  const stopped = yield* Ref.make<ReadonlyArray<string>>([]);

  const deps: SandboxBootDeps = {
    dbExists: () => Effect.succeed(false),
    writeStatus: (_path, phase) => Ref.update(phases, (list) => [...list, phase]),
    fetchBackupTarget: () =>
      Effect.succeed({
        AccessKeyId: "AKIA_TEST",
        SecretAccessKey: "secret",
        Token: "token",
        Expiration: "2099-01-01T00:00:00Z",
        Bucket: "plana-backups",
        Endpoint: "https://r2.example.test",
        Prefix: "env-1/",
      }),
    restoreFiles: () => Ref.update(restoreCount, (n) => n + 1),
    syncFiles: () => Ref.update(syncCount, (n) => n + 1),
    runCommand: ({ command, args }) =>
      Ref.update(commands, (list) => [...list, `${command} ${args.join(" ")}`]),
    probeServerReady: () => Effect.succeed(true),
    startLongLived: ({ command }) =>
      Effect.addFinalizer(() => Ref.update(stopped, (list) => [...list, command])).pipe(
        Effect.as({ exited: Effect.never }),
      ),
    awaitShutdownSignal: Deferred.await(shutdown),
    ...overrides,
  };

  return { deps, phases, commands, restoreCount, syncCount, shutdown, stopped };
});

describe("runSandboxBoot", () => {
  it.effect(
    "transitions restoring -> starting -> serving, uses Litestream restore flags, and flushes on shutdown",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDeps();
        const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));

        yield* Effect.yieldNow;
        yield* Deferred.succeed(harness.shutdown, undefined);
        yield* Fiber.join(fiber);

        const phases = (yield* Ref.get(harness.phases)).map((entry) => entry.phase);
        expect(phases).toEqual(["restoring", "restoring", "starting", "serving"]);

        const commands = yield* Ref.get(harness.commands);
        expect(yield* Ref.get(harness.restoreCount)).toBe(1);
        expect(commands[0]).toContain("litestream restore -if-db-not-exists -if-replica-exists -o");
        // Final native R2 sync on shutdown
        expect(yield* Ref.get(harness.syncCount)).toBe(1);
        expect(yield* Ref.get(harness.stopped)).toEqual(["t3", "litestream"]);
      }),
  );

  it.effect("serves an existing db during retries, then flushes before unmounting", () =>
    Effect.gen(function* () {
      const harness = yield* makeDeps({ dbExists: () => Effect.succeed(true) });
      const order: Array<string> = [];
      const attempts: Array<number> = [];
      const deps: SandboxBootDeps = {
        ...harness.deps,
        fetchBackupTarget: (url, token) =>
          Effect.gen(function* () {
            attempts.push(yield* Clock.currentTimeMillis);
            if (attempts.length <= 5) return yield* offline;
            return yield* harness.deps.fetchBackupTarget(url, token);
          }),
        startLongLived: ({ command }) =>
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              order.push(command);
            }),
          ).pipe(
            Effect.andThen(
              command === "litestream"
                ? Deferred.succeed(harness.shutdown, undefined)
                : Effect.void,
            ),
            Effect.as({ exited: Effect.never }),
          ),
        syncFiles: () =>
          Effect.sync(() => {
            order.push("flush");
          }),
      };
      const fiber = yield* Effect.forkChild(
        runSandboxBoot({ ...BASE_CONFIG, filesCommand: "mount" }, deps),
      );
      yield* TestClock.adjust("1 second");
      expect((yield* Ref.get(harness.phases)).map((entry) => entry.phase)).toEqual([
        "starting",
        "serving",
      ]);
      expect(attempts).toEqual([0]);
      yield* TestClock.adjust("37 seconds");
      expect(attempts).toEqual([0, 2000, 4000, 6000, 8000, 38000]);
      yield* Fiber.join(fiber);
      expect(order).toEqual(["t3", "flush", "litestream", "mount"]);
      expect(yield* Ref.get(harness.restoreCount)).toBe(0);
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("keeps replication paused if credentials recover during a launcher trial", () =>
    Effect.gen(function* () {
      const harness = yield* makeDeps({ dbExists: () => Effect.succeed(true) });
      const launcher = yield* Deferred.make<(enabled: boolean) => Promise<void>>();
      const started: Array<string> = [];
      let attempts = 0;
      const deps: SandboxBootDeps = {
        ...harness.deps,
        fetchBackupTarget: (url, token) =>
          Effect.suspend(() =>
            ++attempts === 1 ? offline : harness.deps.fetchBackupTarget(url, token),
          ),
        startLongLived: (spec) =>
          Effect.gen(function* () {
            started.push(spec.command);
            if (spec.launcher)
              yield* Deferred.succeed(launcher, spec.launcher.setDatabaseReplication);
            return yield* harness.deps.startLongLived(spec);
          }),
      };
      const fiber = yield* Effect.forkChild(
        runSandboxBoot({ ...BASE_CONFIG, serverArgs: [] }, deps),
      );
      yield* TestClock.adjust("1 second");
      expect(started).toEqual(["t3"]);
      const setReplication = yield* Deferred.await(launcher);
      yield* Effect.promise(() => setReplication(true));
      yield* Effect.promise(() => setReplication(false));
      yield* TestClock.adjust("1 second");
      expect(attempts).toBe(2);
      expect(yield* Ref.get(harness.syncCount)).toBe(1);
      expect(started).toEqual(["t3"]);
      yield* Effect.promise(() => setReplication(true));
      yield* TestClock.adjust("60 seconds");
      expect(started).toEqual(["t3", "litestream"]);
      expect(yield* Ref.get(harness.syncCount)).toBe(2);
      yield* Deferred.succeed(harness.shutdown, undefined);
      yield* Fiber.join(fiber);
      expect(yield* Ref.get(harness.syncCount)).toBe(3);
      expect(yield* Ref.get(harness.stopped)).toEqual(["t3", "litestream"]);
      expect(attempts).toBe(2);
    }),
  );

  it.effect("retries a failed recovery sync once without fetching credentials again", () =>
    Effect.gen(function* () {
      const harness = yield* makeDeps({ dbExists: () => Effect.succeed(true) });
      let requests = 0;
      let writes = 0;
      const deps: SandboxBootDeps = {
        ...harness.deps,
        fetchBackupTarget: (url, token) =>
          Effect.gen(function* () {
            if (++requests === 1) return yield* offline;
            const target = yield* harness.deps.fetchBackupTarget(url, token);
            // Inside the refresh margin, an accidental refresh would make another request.
            return { ...target, Expiration: "1970-01-01T00:02:00Z" };
          }),
        syncFiles: (target) =>
          Effect.gen(function* () {
            if (++writes === 1) {
              return yield* new SandboxBootStepError({
                reason: "backup_restore_failed",
                detail: "upload failed",
              });
            }
            yield* harness.deps.syncFiles(target);
          }),
      };
      const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, deps));
      yield* TestClock.adjust("2 seconds");
      expect(writes).toBe(1);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Ref.get(harness.syncCount)).toBe(1);
      expect(requests).toBe(2);
      yield* Deferred.succeed(harness.shutdown, undefined);
      yield* Fiber.join(fiber);
      expect(yield* Ref.get(harness.syncCount)).toBe(2);
    }),
  );

  it.effect("interrupts a pending credential retry on shutdown without starting backups", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const interrupted = yield* Deferred.make<void>();
      const harness = yield* makeDeps({
        dbExists: () => Effect.succeed(true),
        fetchBackupTarget: () =>
          Effect.gen(function* () {
            if (++attempts === 1) return yield* offline;
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            );
          }),
      });
      const fiber = yield* Effect.forkChild(
        runSandboxBoot({ ...BASE_CONFIG, filesCommand: "mount" }, harness.deps),
      );
      yield* TestClock.adjust("10 seconds");
      expect((yield* Ref.get(harness.phases)).at(-1)?.phase).toBe("serving");
      expect(attempts).toBe(2);
      yield* Deferred.succeed(harness.shutdown, undefined);
      yield* Fiber.join(fiber);
      expect(yield* Deferred.isDone(interrupted)).toBe(true);
      yield* TestClock.adjust("1 minute");
      expect(attempts).toBe(2);
      expect(yield* Ref.get(harness.syncCount)).toBe(0);
      expect(yield* Ref.get(harness.stopped)).toEqual(["t3", "mount"]);
    }),
  );

  it.effect("fails with backup_credentials_failed after bounded retries", () =>
    Effect.gen(function* () {
      const fetchAttempts = yield* Ref.make(0);
      const harness = yield* makeDeps({
        fetchBackupTarget: () =>
          Ref.update(fetchAttempts, (count) => count + 1).pipe(
            Effect.andThen(
              Effect.fail(
                new SandboxBootStepError({
                  reason: "backup_credentials_failed",
                  detail: "HTTP 503",
                }),
              ),
            ),
          ),
      });

      const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));
      yield* TestClock.adjust("8 seconds");
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Ref.get(fetchAttempts)).toBe(5);
      const lastPhase = (yield* Ref.get(harness.phases)).at(-1);
      expect(lastPhase?.phase).toBe("failed");
      if (lastPhase?.phase === "failed") {
        expect(lastPhase.reason).toBe("backup_credentials_failed");
      }
    }),
  );

  it.effect("fails with backup_restore_failed after bounded retries", () =>
    Effect.gen(function* () {
      const restoreAttempts = yield* Ref.make(0);
      const harness = yield* makeDeps({
        restoreFiles: () =>
          Ref.update(restoreAttempts, (count) => count + 1).pipe(
            Effect.andThen(
              Effect.fail(
                new SandboxBootStepError({
                  reason: "backup_restore_failed",
                  detail: "R2 list returned HTTP 503",
                }),
              ),
            ),
          ),
      });

      const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));
      yield* TestClock.adjust("9 seconds");
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Ref.get(restoreAttempts)).toBe(4);
      expect(yield* Ref.get(harness.commands)).toEqual([]);
      const lastPhase = (yield* Ref.get(harness.phases)).at(-1);
      expect(lastPhase?.phase).toBe("failed");
      if (lastPhase?.phase === "failed") {
        expect(lastPhase.reason).toBe("backup_restore_failed");
      }
    }),
  );
});
