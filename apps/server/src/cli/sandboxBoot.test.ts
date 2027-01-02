import type { SandboxBootPhase } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";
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

const makeDeps = Effect.fn("SandboxBootTest.makeDeps")(function* (
  overrides: Partial<SandboxBootDeps> = {},
) {
  const phases = yield* Ref.make<ReadonlyArray<SandboxBootPhase>>([]);
  const commands = yield* Ref.make<ReadonlyArray<string>>([]);
  const restoreCount = yield* Ref.make(0);
  const syncModes = yield* Ref.make<ReadonlyArray<string>>([]);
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
    syncFiles: (_target, mode) => Ref.update(syncModes, (modes) => [...modes, mode]),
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

  return { deps, phases, commands, restoreCount, syncModes, shutdown, stopped };
});

describe("runSandboxBoot", () => {
  it.effect(
    "transitions restoring -> starting -> serving, uses Litestream restore flags, and flushes on shutdown",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDeps();
        const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));

        yield* TestClock.adjust("60 seconds");
        yield* Deferred.succeed(harness.shutdown, undefined);
        yield* Fiber.join(fiber);

        const phases = (yield* Ref.get(harness.phases)).map((entry) => entry.phase);
        expect(phases).toEqual(["restoring", "restoring", "starting", "serving"]);

        const commands = yield* Ref.get(harness.commands);
        expect(yield* Ref.get(harness.restoreCount)).toBe(1);
        expect(commands[0]).toContain("litestream restore -if-db-not-exists -if-replica-exists -o");
        expect(yield* Ref.get(harness.syncModes)).toEqual(["periodic", "shutdown"]);
        expect(yield* Ref.get(harness.stopped)).toEqual(["t3", "litestream"]);
      }),
  );

  it.effect("skips restore for an existing db, flushes first and unmounts files last", () =>
    Effect.gen(function* () {
      const harness = yield* makeDeps({ dbExists: () => Effect.succeed(true) });
      const order: Array<string> = [];
      let attempts = 0;
      const deps: SandboxBootDeps = {
        ...harness.deps,
        fetchBackupTarget: (url, token) =>
          Effect.suspend(() =>
            ++attempts <= 5
              ? Effect.fail(
                  new SandboxBootStepError({
                    reason: "backup_credentials_failed",
                    detail: "offline",
                  }),
                )
              : harness.deps.fetchBackupTarget(url, token),
          ),
        startLongLived: ({ command }) =>
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              order.push(command);
            }),
          ).pipe(Effect.as({ exited: Effect.never })),
        syncFiles: () =>
          Effect.sync(() => {
            order.push("flush");
          }),
      };
      const fiber = yield* Effect.forkChild(
        runSandboxBoot({ ...BASE_CONFIG, filesCommand: "mount" }, deps),
      );
      yield* TestClock.adjust("39 seconds");
      expect(attempts).toBe(6);
      yield* Deferred.succeed(harness.shutdown, undefined);
      yield* Fiber.join(fiber);
      expect(order).toEqual(["t3", "flush", "litestream", "mount"]);
      expect((yield* Ref.get(harness.phases)).map((entry) => entry.phase)).toEqual([
        "starting",
        "serving",
      ]);
      expect(
        (yield* Ref.get(harness.commands)).some((cmd) => cmd.startsWith("litestream restore")),
      ).toBe(false);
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
