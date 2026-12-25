import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectSlug, type SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import { publishOutputs, reserveOutputs } from "@t3tools/shared/sandboxOutputs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import { ChildProcess } from "effect/process";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  type MountReleaseStatus,
  RCLONE_PDEATHSIG_PYTHON,
  SANDBOX_FILES_MOUNTS,
  SandboxFilesCredentialsError,
  type SandboxFilesDeps,
  SandboxFilesRecoveryError,
  type WritableCacheState,
  acquireWritableMountLock,
  cleanupGuardTarget,
  finalizeWritableCacheDir,
  findGuardFuseMounts,
  findOrphanRclonePids,
  hasInvalidUtf8Filename,
  inspectWritableCacheDir,
  inspectWritablePendingState,
  makeSingleShotRcloneRegistry,
  parseFuseMountedFromProcMounts,
  parseStrictRecoveryMarkerMount,
  parseStrictVfsMeta,
  prepareWritableCacheDir,
  reserveMountPath,
  runSandboxFiles,
  runWritableRecoveryWatcher,
  sandboxFilesExitCode,
  superviseSandboxFilesMount,
  waitForWritableCacheClean,
  wrapRcloneSpawner,
  writableCacheDirFor,
  writableGuardPrefixFor,
  writableRecoveryMarkerFor,
  writableReplayBackupDirFor,
  writableReplayStagePrefixFor,
} from "./sandboxFiles.ts";

const HOUR = 3_600_000;
const decodeProjectSlug = Schema.decodeUnknownEffect(ProjectSlug);
const [filesMount, outputsMount] = SANDBOX_FILES_MOUNTS as [
  (typeof SANDBOX_FILES_MOUNTS)[number],
  (typeof SANDBOX_FILES_MOUNTS)[number],
];

const credentialsExpiringAt = (
  ms: number,
  label: string,
  prefix = "files",
): SandboxBackupCredentials => ({
  AccessKeyId: "key",
  SecretAccessKey: label,
  Token: `token-${label}`,
  Expiration: DateTime.formatIso(DateTime.makeUnsafe(ms)),
  Bucket: "plana-project-files",
  Endpoint: "https://account.eu.r2.cloudflarestorage.com",
  Prefix: `orgs/org-1/${prefix}/`,
});

const rcloneVfsMeta = (dirty: boolean, size = 9) =>
  JSON.stringify({
    ModTime: "2026-12-18T12:00:00Z",
    ATime: "2026-12-18T12:00:00Z",
    Size: size,
    Rs: [{ Pos: 0, Size: size }],
    Fingerprint: `${size},2026-12-18T12:00:00Z`,
    Dirty: dirty,
  });

const makeHarness = (
  fetchCredentials: (
    attempt: number,
  ) => Effect.Effect<SandboxBackupCredentials, SandboxFilesCredentialsError>,
  options?: {
    readonly releaseStatus?: (label: string) => MountReleaseStatus;
    readonly inspectPendingState?: () => Effect.Effect<MountReleaseStatus>;
    readonly onUnflushedExit?: (status: Exclude<MountReleaseStatus, "clean">) => void;
    readonly failHealth?: (label: string) => {
      readonly healthy: Ref.Ref<boolean>;
      readonly signal: Deferred.Deferred<void>;
    };
  },
) => {
  const events: Array<string> = [];
  let fetches = 0;
  const deps: SandboxFilesDeps = {
    mount: (mountOptions) =>
      Effect.gen(function* () {
        const label = Redacted.value(
          mountOptions.credentials.secretAccessKey as Redacted.Redacted<string>,
        );
        events.push(
          `mount ${mountOptions.path} ${mountOptions.mode} ${mountOptions.prefix} ${label}`,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => void events.push(`unmount ${label}`)));
        const health = options?.failHealth?.(label);
        return {
          path: mountOptions.path ?? "",
          releaseStatus: () => Effect.succeed(options?.releaseStatus?.(label) ?? "clean"),
          ...(health
            ? {
                isHealthy: () => Ref.get(health.healthy),
                awaitUnhealthy: Deferred.await(health.signal),
              }
            : {}),
        };
      }),
    fetchCredentials: () => Effect.suspend(() => fetchCredentials(fetches++)),
    ...(options?.inspectPendingState
      ? { inspectPendingState: () => options.inspectPendingState!() }
      : {}),
    ...(options?.onUnflushedExit
      ? {
          onUnflushedExit: (_mount, status) => Effect.sync(() => options.onUnflushedExit?.(status)),
        }
      : {}),
  };
  return { events, deps, fetches: () => fetches };
};

const supervise = (harness: ReturnType<typeof makeHarness>, mount = filesMount) =>
  Effect.gen(function* () {
    const fiber = yield* superviseSandboxFilesMount(harness.deps, mount).pipe(
      Effect.scoped,
      Effect.forkChild,
    );
    yield* TestClock.adjust(0);
    return fiber;
  });

describe("superviseSandboxFilesMount", () => {
  it.effect(
    "protects the output path before mount and after revocation without losing local files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const path = root + "/outputs";
        const save = fs.writeFileString(path + "/result", "new");
        yield* fs.makeDirectory(path);
        yield* fs.writeFileString(path + "/result", "legacy");
        yield* reserveOutputs(path);
        const recovery = (yield* fs.readDirectory(root)).find((name) =>
          name.startsWith(".local-recovery-"),
        );
        expect(yield* fs.readFileString(root + "/" + recovery + "/outputs/result")).toBe("legacy");
        expect(yield* Effect.isFailure(fs.makeDirectory(path, { recursive: true }))).toBe(true);
        expect(yield* Effect.isFailure(save)).toBe(true);

        const first = yield* Scope.make();
        const second = yield* Scope.make();
        const oldTarget = yield* fs.makeTempDirectoryScoped({ directory: root });
        const newTarget = yield* fs.makeTempDirectoryScoped({ directory: root });
        yield* publishOutputs(path, oldTarget).pipe(Effect.provideService(Scope.Scope, first));
        yield* publishOutputs(path, newTarget).pipe(Effect.provideService(Scope.Scope, second));
        yield* Scope.close(first, Exit.void);
        yield* save;
        expect(yield* fs.readFileString(newTarget + "/result")).toBe("new");
        yield* Scope.close(second, Exit.void);
        expect(yield* Effect.isFailure(save)).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("mounts read-only files and read-write outputs under their granted prefix", () =>
    Effect.gen(function* () {
      const files = makeHarness(() => Effect.succeed(credentialsExpiringAt(HOUR, "a")));
      const outputs = makeHarness(() =>
        Effect.succeed(credentialsExpiringAt(HOUR, "a", "outputs")),
      );
      const fibers = [yield* supervise(files, filesMount), yield* supervise(outputs, outputsMount)];
      expect(files.events).toEqual([`mount /mnt/plana/files read-only orgs/org-1/files/ a`]);
      expect(outputs.events).toEqual([`mount /mnt/plana/outputs read-write orgs/org-1/outputs/ a`]);
      const closing = yield* Effect.forkChild(Effect.forEach(fibers, Fiber.interrupt));
      yield* TestClock.adjust(10_000);
      yield* Fiber.join(closing);
    }),
  );

  it.effect(
    "serializes writable renewal, resumes recoverable dirty releases, fails fatal corrupt releases, and flags unflushed shutdowns",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness((attempt) =>
          Effect.succeed(credentialsExpiringAt(HOUR * (attempt + 1), `c${attempt}`, "outputs")),
        );
        const fiber = yield* supervise(harness, outputsMount);
        yield* TestClock.adjust(HOUR - 11 * 60_000);
        expect(harness.fetches()).toBe(1);
        yield* TestClock.adjust(2 * 60_000);
        expect(harness.events.slice(1)).toEqual([
          "unmount c0",
          "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ c1",
        ]);
        yield* Fiber.interrupt(fiber);
        expect(harness.events.at(-1)).toBe("unmount c1");

        // Recoverable dirty release on renewal keeps supervising so the replacement mount resumes
        // uploading from the same cache directory; dirty final shutdown notifies onUnflushedExit.
        const dirtyBase = yield* Clock.currentTimeMillis;
        const unflushed: Array<string> = [];
        const dirtyHarness = makeHarness(
          (attempt) =>
            Effect.succeed(
              credentialsExpiringAt(dirtyBase + HOUR * (attempt + 1), `d${attempt}`, "outputs"),
            ),
          {
            releaseStatus: () => "dirty",
            onUnflushedExit: (status) => unflushed.push(status),
          },
        );
        const dirtyFiber = yield* supervise(dirtyHarness, outputsMount);
        yield* TestClock.adjust(HOUR);
        expect(dirtyHarness.events).toEqual([
          "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ d0",
          "unmount d0",
          "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ d1",
        ]);
        expect(unflushed).toEqual([]);
        yield* Fiber.interrupt(dirtyFiber);
        expect(unflushed).toEqual(["dirty"]);

        // Corrupt cache on release fails closed with SandboxFilesRecoveryError instead of remounting.
        const corruptBase = yield* Clock.currentTimeMillis;
        const corruptHarness = makeHarness(
          (attempt) =>
            Effect.succeed(
              credentialsExpiringAt(corruptBase + HOUR * (attempt + 1), `e${attempt}`, "outputs"),
            ),
          { releaseStatus: (label) => (label === "e0" ? "corrupt" : "clean") },
        );
        const corruptFiber = yield* Effect.result(
          superviseSandboxFilesMount(corruptHarness.deps, outputsMount).pipe(Effect.scoped),
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust(0);
        yield* TestClock.adjust(HOUR);
        const corruptResult = yield* Fiber.join(corruptFiber);
        expect(Result.isFailure(corruptResult) && corruptResult.failure).toMatchObject({
          _tag: "SandboxFilesRecoveryError",
          fatal: true,
        });
        expect(corruptHarness.events).toEqual([
          "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ e0",
          "unmount e0",
        ]);
      }),
  );

  it.effect("immediately releases and remounts when a writable mount becomes unhealthy", () =>
    Effect.gen(function* () {
      const healthy = yield* Ref.make(true);
      const signal = yield* Deferred.make<void>();
      const harness = makeHarness(
        (attempt) =>
          Effect.succeed(credentialsExpiringAt(HOUR * (attempt + 1), `h${attempt}`, "outputs")),
        {
          failHealth: (label) => (label === "h0" ? { healthy, signal } : undefined!),
        },
      );
      const fiber = yield* supervise(harness, outputsMount);
      expect(harness.events).toEqual([
        "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ h0",
      ]);
      // Simulate unexpected rclone unmount long before renewal or TICK.
      yield* Ref.set(healthy, false);
      yield* Deferred.succeed(signal, undefined);
      yield* TestClock.adjust(0);
      expect(harness.events).toEqual([
        "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ h0",
        "unmount h0",
        "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ h1",
      ]);
      yield* Fiber.interrupt(fiber);

      // Retain dirty status across failed replacement attempts so SIGTERM still reports unflushed exit.
      const dirtyHealthy = yield* Ref.make(true);
      const dirtySignal = yield* Deferred.make<void>();
      const unflushed: Array<string> = [];
      const failedReplacement = makeHarness(
        (attempt) =>
          attempt === 0
            ? Effect.succeed(credentialsExpiringAt(HOUR, "u0", "outputs"))
            : Effect.fail(new SandboxFilesCredentialsError({ detail: "HTTP 403", denied: true })),
        {
          releaseStatus: () => "dirty",
          onUnflushedExit: (status) => unflushed.push(status),
          failHealth: (label) =>
            label === "u0" ? { healthy: dirtyHealthy, signal: dirtySignal } : undefined!,
        },
      );
      const dirtyFiber = yield* supervise(failedReplacement, outputsMount);
      yield* Ref.set(dirtyHealthy, false);
      yield* Deferred.succeed(dirtySignal, undefined);
      yield* TestClock.adjust(0);
      yield* Fiber.interrupt(dirtyFiber);
      expect(unflushed).toEqual(["dirty"]);
    }),
  );

  it.effect("unmounts when the policy API refuses, and mounts again once it allows", () =>
    Effect.gen(function* () {
      const harness = makeHarness((attempt) =>
        attempt === 1
          ? Effect.fail(new SandboxFilesCredentialsError({ detail: "HTTP 403", denied: true }))
          : Effect.succeed(credentialsExpiringAt(HOUR * (attempt + 1), `c${attempt}`)),
      );
      const fiber = yield* supervise(harness);
      yield* TestClock.adjust(HOUR - 10 * 60_000);
      expect(harness.events.slice(1)).toEqual(["unmount c0"]);
      yield* TestClock.adjust(30_000);
      expect(harness.events.at(-1)).toBe("mount /mnt/plana/files read-only orgs/org-1/files/ c2");
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("keeps the mount through a transient failure until its credentials expire", () =>
    Effect.gen(function* () {
      const harness = makeHarness((attempt) =>
        attempt === 0
          ? Effect.succeed(credentialsExpiringAt(HOUR, "c0"))
          : Effect.fail(new SandboxFilesCredentialsError({ detail: "HTTP 503", denied: false })),
      );
      const fiber = yield* supervise(harness);
      yield* TestClock.adjust(HOUR - 60_000);
      expect(harness.events).toHaveLength(1);
      yield* TestClock.adjust(2 * 60_000);
      expect(harness.events.slice(1)).toEqual(["unmount c0"]);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("waits for dirty VFS writeback to complete before deleting the cache dir", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const cacheDir = yield* fs.makeTempDirectory({ directory: root, prefix: ".cache-" });
      const dataFile = `${cacheDir}/vfs/r2/bucket/orgs/org-1/outputs/report.pdf`;
      const metaFile = `${cacheDir}/vfsMeta/r2/bucket/orgs/org-1/outputs/report.pdf`;
      yield* fs.makeDirectory(`${cacheDir}/vfs/r2/bucket/orgs/org-1/outputs`, { recursive: true });
      yield* fs.makeDirectory(`${cacheDir}/vfsMeta/r2/bucket/orgs/org-1/outputs`, {
        recursive: true,
      });
      yield* fs.writeFileString(dataFile, "pdf-bytes");
      yield* fs.writeFileString(metaFile, rcloneVfsMeta(true));

      expect(yield* inspectWritableCacheDir(cacheDir)).toEqual({
        status: "dirty",
        clean: false,
        dirtyFiles: ["r2/bucket/orgs/org-1/outputs/report.pdf"],
      });

      const polls = yield* Queue.unbounded<WritableCacheState>();
      const waiting = yield* waitForWritableCacheClean(cacheDir, "/mnt/plana/outputs", {
        onPoll: (state) => Queue.offer(polls, state).pipe(Effect.asVoid),
      }).pipe(Effect.forkChild);
      expect(yield* Queue.take(polls)).toEqual({
        status: "dirty",
        clean: false,
        dirtyFiles: ["r2/bucket/orgs/org-1/outputs/report.pdf"],
      });
      // Still uploading 10 seconds later (past the old 7-second sleep).
      for (let i = 0; i < 20; i += 1) {
        yield* TestClock.adjust(500);
        expect((yield* Queue.take(polls)).clean).toBe(false);
      }
      yield* fs.writeFileString(metaFile, rcloneVfsMeta(false));
      yield* TestClock.adjust(500);
      expect(yield* Queue.take(polls)).toEqual({ status: "clean", clean: true });
      yield* TestClock.adjust(500);
      expect(yield* Queue.take(polls)).toEqual({ status: "clean", clean: true });
      expect(yield* Fiber.join(waiting)).toEqual({ status: "clean", clean: true });

      const finalized = yield* finalizeWritableCacheDir(cacheDir, "/mnt/plana/outputs", root);
      expect(finalized).toEqual({ status: "clean", preserved: false });
      expect(yield* fs.exists(cacheDir)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves dirty caches in place for resumption and quarantines corrupt caches with a durable recovery marker",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const mountPath = paths.join(root, "case-1");

        // Case 1: valid Dirty: true cache stays in place at the deterministic path for resumption.
        const dirtyCache = writableCacheDirFor(paths, mountPath);
        const dirtyData = `${dirtyCache}/vfs/r2/bucket/outputs/unsaved.txt`;
        const dirtyMeta = `${dirtyCache}/vfsMeta/r2/bucket/outputs/unsaved.txt`;
        yield* fs.makeDirectory(`${dirtyCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${dirtyCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(dirtyData, "important-output");
        yield* fs.writeFileString(dirtyMeta, rcloneVfsMeta(true, 16));

        const polls = yield* Queue.unbounded<WritableCacheState>();
        const waiting = yield* waitForWritableCacheClean(dirtyCache, mountPath, {
          pollInterval: "500 millis",
          timeout: "2 seconds",
          onPoll: (state) => Queue.offer(polls, state).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        expect((yield* Queue.take(polls)).clean).toBe(false);
        for (let i = 0; i < 4; i += 1) {
          yield* TestClock.adjust(500);
          expect((yield* Queue.take(polls)).clean).toBe(false);
        }
        expect(yield* Fiber.join(waiting)).toEqual({
          status: "dirty",
          clean: false,
          dirtyFiles: ["r2/bucket/outputs/unsaved.txt"],
        });

        const preserved = yield* finalizeWritableCacheDir(dirtyCache, mountPath, root);
        expect(preserved).toEqual({
          status: "dirty",
          preserved: true,
          recovery: dirtyCache,
          dirtyFiles: ["r2/bucket/outputs/unsaved.txt"],
        });
        const preparedDirty = yield* prepareWritableCacheDir(dirtyCache, mountPath, root);
        expect(preparedDirty.hadPendingDirty).toBe(true);
        expect([...preparedDirty.expectedDirtySizes.entries()]).toEqual([
          ["r2/bucket/outputs/unsaved.txt", 16],
        ]);
        expect(yield* fs.readFileString(`${dirtyCache}/vfs/r2/bucket/outputs/unsaved.txt`)).toBe(
          "important-output",
        );
        // Independent pre-replay backup also holds a copy of the pending dirty file.
        const replayBackup = writableReplayBackupDirFor(paths, mountPath, root);
        expect(yield* fs.readFileString(`${replayBackup}/vfs/r2/bucket/outputs/unsaved.txt`)).toBe(
          "important-output",
        );

        // Case 2: cached data file without matching vfsMeta record is quarantined and writes a
        // durable recovery marker that blocks fresh publication until reconciled.
        const corruptMount = paths.join(root, "case-2");
        const orphanCache = writableCacheDirFor(paths, corruptMount);
        yield* fs.makeDirectory(`${orphanCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${orphanCache}/vfs/r2/bucket/outputs/orphan.bin`, "bytes");
        const orphanResult = yield* finalizeWritableCacheDir(orphanCache, corruptMount, root);
        expect(orphanResult.status).toBe("corrupt");
        if (orphanResult.status === "corrupt") {
          expect(
            yield* fs.readFileString(`${orphanResult.recovery}/vfs/r2/bucket/outputs/orphan.bin`),
          ).toBe("bytes");
          expect(yield* fs.exists(writableRecoveryMarkerFor(paths, corruptMount, "cache"))).toBe(
            true,
          );
        }
        const blocked = yield* Effect.flip(
          prepareWritableCacheDir(orphanCache, corruptMount, root),
        );
        expect(blocked).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });

        // Case 3: Dirty: true metadata without corresponding data bytes is classified as corrupt.
        const missingDataMount = paths.join(root, "case-3");
        const missingDataCache = writableCacheDirFor(paths, missingDataMount);
        yield* fs.makeDirectory(`${missingDataCache}/vfsMeta/r2/bucket/outputs`, {
          recursive: true,
        });
        yield* fs.writeFileString(
          `${missingDataCache}/vfsMeta/r2/bucket/outputs/ghost.txt`,
          rcloneVfsMeta(true, 42),
        );
        expect(yield* inspectWritableCacheDir(missingDataCache)).toEqual({
          status: "corrupt",
          clean: false,
          dirtyFiles: ["r2/bucket/outputs/ghost.txt"],
        });

        // Case 3b: Dirty: true metadata declaring a 4,096-byte cached range alongside a truncated
        // 0-byte data file is classified as corrupt and quarantined instead of uploaded.
        const truncatedMount = paths.join(root, "case-truncated");
        const truncatedCache = writableCacheDirFor(paths, truncatedMount);
        yield* fs.makeDirectory(`${truncatedCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${truncatedCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${truncatedCache}/vfs/r2/bucket/outputs/report.bin`, "");
        yield* fs.writeFileString(
          `${truncatedCache}/vfsMeta/r2/bucket/outputs/report.bin`,
          rcloneVfsMeta(true, 4096),
        );
        expect(yield* inspectWritableCacheDir(truncatedCache)).toEqual({
          status: "corrupt",
          clean: false,
          dirtyFiles: ["r2/bucket/outputs/report.bin"],
        });
        expect(
          yield* Effect.flip(prepareWritableCacheDir(truncatedCache, truncatedMount, root)),
        ).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });

        // Case 3c: Truncated partial cache (5-byte file declaring Size: 4096 with Rs ending at 5)
        // is classified as corrupt because rclone reload replaces recorded Size with st_size.
        const partialTruncMount = paths.join(root, "case-partial-trunc");
        const partialTruncCache = writableCacheDirFor(paths, partialTruncMount);
        yield* fs.makeDirectory(`${partialTruncCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${partialTruncCache}/vfsMeta/r2/bucket/outputs`, {
          recursive: true,
        });
        yield* fs.writeFileString(`${partialTruncCache}/vfs/r2/bucket/outputs/patch.bin`, "12345");
        yield* fs.writeFileString(
          `${partialTruncCache}/vfsMeta/r2/bucket/outputs/patch.bin`,
          JSON.stringify({ Size: 4096, Rs: [{ Pos: 0, Size: 5 }], Dirty: true }),
        );
        expect(yield* inspectWritableCacheDir(partialTruncCache)).toEqual({
          status: "corrupt",
          clean: false,
          dirtyFiles: ["r2/bucket/outputs/patch.bin"],
        });

        // Case 3d: Malformed timestamps, non-string Fingerprint, non-integer Go int64 tokens
        // (`5.0`, `5e0`), `\u`-escaped timestamps, and duplicate/case-folded keys (`"Dirty":false,"dirty":true`)
        // all classify as corrupt so rclone never reloads or deletes them.
        for (const [label, rawMeta] of [
          [
            "bad-modtime",
            JSON.stringify({
              ModTime: "not-a-date",
              ATime: "2026-12-18T12:00:00Z",
              Size: 5,
              Rs: [{ Pos: 0, Size: 5 }],
              Fingerprint: "fp",
              Dirty: true,
            }),
          ],
          [
            "bad-atime",
            JSON.stringify({
              ModTime: "2026-12-18T12:00:00Z",
              ATime: "2026-02-29T12:00:00Z",
              Size: 5,
              Rs: [{ Pos: 0, Size: 5 }],
              Fingerprint: "fp",
              Dirty: true,
            }),
          ],
          [
            "bad-fingerprint",
            JSON.stringify({
              ModTime: "2026-12-18T12:00:00Z",
              ATime: "2026-12-18T12:00:00Z",
              Size: 5,
              Rs: [{ Pos: 0, Size: 5 }],
              Fingerprint: 12345,
              Dirty: true,
            }),
          ],
          [
            "float-size",
            '{"ModTime":"2026-12-18T12:00:00Z","ATime":"2026-12-18T12:00:00Z","Size":5.0,"Rs":[{"Pos":0,"Size":5}],"Fingerprint":"fp","Dirty":true}',
          ],
          [
            "exp-range-size",
            '{"ModTime":"2026-12-18T12:00:00Z","ATime":"2026-12-18T12:00:00Z","Size":5,"Rs":[{"Pos":0,"Size":5e0}],"Fingerprint":"fp","Dirty":true}',
          ],
          [
            "escaped-timestamp",
            '{"ModTime":"2026-12-18T12:00:00\\u005a","ATime":"2026-12-18T12:00:00Z","Size":5,"Rs":[{"Pos":0,"Size":5}],"Fingerprint":"fp","Dirty":true}',
          ],
          [
            "case-folded-dirty-collision",
            '{"ModTime":"2026-12-18T12:00:00Z","ATime":"2026-12-18T12:00:00Z","Size":5,"Rs":[{"Pos":0,"Size":5}],"Fingerprint":"fp","Dirty":false,"dirty":true}',
          ],
          [
            "lowercase-dirty-only",
            '{"ModTime":"2026-12-18T12:00:00Z","ATime":"2026-12-18T12:00:00Z","Size":5,"Rs":[{"Pos":0,"Size":5}],"Fingerprint":"fp","dirty":true}',
          ],
          [
            "unicode-fold-size",
            '{"ModTime":"2026-12-18T12:00:00Z","ATime":"2026-12-18T12:00:00Z","\\u017fize":5,"Rs":[{"Pos":0,"Size":5}],"Fingerprint":"fp","Dirty":true}',
          ],
        ] as const) {
          expect(parseStrictVfsMeta(rawMeta)).toBeUndefined();
          const badMount = paths.join(root, `case-${label}`);
          const badCache = writableCacheDirFor(paths, badMount);
          yield* fs.makeDirectory(`${badCache}/vfs/r2/bucket/outputs`, { recursive: true });
          yield* fs.makeDirectory(`${badCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
          yield* fs.writeFileString(`${badCache}/vfs/r2/bucket/outputs/doc.bin`, "12345");
          yield* fs.writeFileString(`${badCache}/vfsMeta/r2/bucket/outputs/doc.bin`, rawMeta);
          expect(yield* inspectWritableCacheDir(badCache)).toEqual({
            status: "corrupt",
            clean: false,
            dirtyFiles: ["r2/bucket/outputs/doc.bin"],
          });
        }

        // Case 3e: UTF-8 BOM-prefixed vfsMeta bytes are rejected because Go's JSON decoder rejects
        // leading BOM bytes and rclone would delete the backing file on reload.
        const bomMount = paths.join(root, "case-bom");
        const bomCache = writableCacheDirFor(paths, bomMount);
        yield* fs.makeDirectory(`${bomCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${bomCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${bomCache}/vfs/r2/bucket/outputs/bom.bin`, "12345");
        const validBytes = new TextEncoder().encode(rcloneVfsMeta(true, 5));
        const bomBytes = new Uint8Array(3 + validBytes.length);
        bomBytes.set([0xef, 0xbb, 0xbf], 0);
        bomBytes.set(validBytes, 3);
        yield* fs.writeFile(`${bomCache}/vfsMeta/r2/bucket/outputs/bom.bin`, bomBytes);
        expect(yield* inspectWritableCacheDir(bomCache)).toEqual({
          status: "corrupt",
          clean: false,
          dirtyFiles: ["r2/bucket/outputs/bom.bin"],
        });

        // Case 3f: Incomplete dirty ranges (4,096-byte sparse file with only 5 cached bytes or a
        // mid-file gap) are quarantined instead of letting rclone overwrite R2 with missing bytes.
        for (const [label, ranges] of [
          ["incomplete-prefix", [{ Pos: 0, Size: 5 }]],
          [
            "gap-middle",
            [
              { Pos: 0, Size: 2048 },
              { Pos: 2049, Size: 2047 },
            ],
          ],
          ["null-ranges-nonzero", null],
        ] as const) {
          const incompleteMount = paths.join(root, `case-${label}`);
          const incompleteCache = writableCacheDirFor(paths, incompleteMount);
          yield* fs.makeDirectory(`${incompleteCache}/vfs/r2/bucket/outputs`, { recursive: true });
          yield* fs.makeDirectory(`${incompleteCache}/vfsMeta/r2/bucket/outputs`, {
            recursive: true,
          });
          const sparsePath = `${incompleteCache}/vfs/r2/bucket/outputs/patch.bin`;
          yield* fs.writeFileString(sparsePath, "12345");
          yield* fs.truncate(sparsePath, 4096);
          yield* fs.writeFileString(
            `${incompleteCache}/vfsMeta/r2/bucket/outputs/patch.bin`,
            JSON.stringify({
              ModTime: "2026-12-18T12:00:00.123456789Z",
              ATime: "0001-01-01T00:00:00Z",
              Size: 4096,
              Rs: ranges,
              Fingerprint: "4096,2026-12-18T12:00:00Z",
              Dirty: true,
            }),
          );
          expect(yield* inspectWritableCacheDir(incompleteCache)).toEqual({
            status: "corrupt",
            clean: false,
            dirtyFiles: ["r2/bucket/outputs/patch.bin"],
          });
        }

        // Valid multi-chunk completely covered dirty file and 0-byte empty dirty file classify as dirty.
        const completeMount = paths.join(root, "case-complete");
        const completeCache = writableCacheDirFor(paths, completeMount);
        yield* fs.makeDirectory(`${completeCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${completeCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        const fullPath = `${completeCache}/vfs/r2/bucket/outputs/full.bin`;
        yield* fs.writeFileString(fullPath, "x".repeat(4096));
        yield* fs.writeFileString(
          `${completeCache}/vfsMeta/r2/bucket/outputs/full.bin`,
          JSON.stringify({
            ModTime: "2026-12-18T12:00:00.123456789Z",
            ATime: "0001-01-01T00:00:00Z",
            Size: 4096,
            Rs: [
              { Pos: 2048, Size: 2048 },
              { Pos: 0, Size: 2048 },
            ],
            Fingerprint: "4096,2026-12-18T12:00:00Z",
            Dirty: true,
          }),
        );
        yield* fs.writeFileString(`${completeCache}/vfs/r2/bucket/outputs/empty.txt`, "");
        yield* fs.writeFileString(
          `${completeCache}/vfsMeta/r2/bucket/outputs/empty.txt`,
          JSON.stringify({ Size: 0, Rs: null, Dirty: true }),
        );
        expect(yield* inspectWritableCacheDir(completeCache)).toEqual({
          status: "dirty",
          clean: false,
          dirtyFiles: ["r2/bucket/outputs/empty.txt", "r2/bucket/outputs/full.bin"],
        });

        // Case 3g: Invalid UTF-8 filenames fail closed instead of disappearing on NotFound lstat.
        expect(hasInvalidUtf8Filename([new Uint8Array([0x66, 0x6f, 0x6f, 0xff])])).toBe(true);
        expect(hasInvalidUtf8Filename([new TextEncoder().encode("valid-file.txt")])).toBe(false);
        const mockFs = FileSystem.makeNoop({
          exists: (p) => Effect.succeed(p === "/virtual-cache/vfs"),
          readDirectory: (p) =>
            Effect.succeed(p === "/virtual-cache/vfs" ? ["bad\uFFFDname.txt"] : []),
          lstat: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "lstat",
                description: "ENOENT",
              }),
            ),
        });
        expect(
          yield* inspectWritableCacheDir("/virtual-cache").pipe(
            Effect.provideService(FileSystem.FileSystem, mockFs),
          ),
        ).toEqual({
          status: "corrupt",
          clean: false,
          dirtyFiles: ["<unreadable-cache>"],
        });

        // Case 4: if writing the recovery marker fails (e.g. ENOSPC / unwritable parent), the
        // corrupt cache stays intact in place so restart still detects corruption and blocks.
        const unwritableParent = paths.join(root, "readonly-parent");
        const protectedMount = paths.join(unwritableParent, "case-4");
        const protectedCache = writableCacheDirFor(paths, protectedMount);
        yield* fs.makeDirectory(`${protectedCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${protectedCache}/vfs/r2/bucket/outputs/unsaved.bin`, "data");
        yield* fs.chmod(unwritableParent, 0o555);
        yield* Effect.gen(function* () {
          const firstAttempt = yield* Effect.flip(
            prepareWritableCacheDir(protectedCache, protectedMount, unwritableParent),
          );
          expect(firstAttempt).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });
          expect(yield* fs.exists(protectedCache)).toBe(true);
          const secondAttempt = yield* Effect.flip(
            prepareWritableCacheDir(protectedCache, protectedMount, unwritableParent),
          );
          expect(secondAttempt).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });
        }).pipe(Effect.ensuring(fs.chmod(unwritableParent, 0o700).pipe(Effect.ignore)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps a healthy recovering mount alive past 125 seconds and publishes only after writeback completes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const mountPath = paths.join(root, "outputs");
        const cacheDir = writableCacheDirFor(paths, mountPath);
        const replayBackupDir = writableReplayBackupDirFor(paths, mountPath, root);
        const dataFile = `${cacheDir}/vfs/r2/bucket/outputs/big.bin`;
        const metaFile = `${cacheDir}/vfsMeta/r2/bucket/outputs/big.bin`;
        yield* fs.makeDirectory(`${cacheDir}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${cacheDir}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(dataFile, "large-payload");
        yield* fs.writeFileString(metaFile, rcloneVfsMeta(true, 13));

        const prepared = yield* prepareWritableCacheDir(cacheDir, mountPath, root);
        expect(prepared.hadPendingDirty).toBe(true);
        expect(yield* fs.exists(replayBackupDir)).toBe(true);

        let publishedCount = 0;
        const polls = yield* Queue.unbounded<WritableCacheState>();
        const watcher = yield* runWritableRecoveryWatcher({
          cacheDir,
          mountPath,
          expectedDirtySizes: prepared.expectedDirtySizes,
          replayBackupDir,
          isHealthy: () => Effect.succeed(true),
          onClean: () => Effect.sync(() => void (publishedCount += 1)),
          onCorrupt: () => Effect.die("unexpected corrupt"),
          onPoll: (state) => Queue.offer(polls, state).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);

        expect((yield* Queue.take(polls)).status).toBe("dirty");
        // Advance 125 seconds (250 polls at 500ms) while upload is still running.
        for (let i = 0; i < 250; i += 1) {
          yield* TestClock.adjust(500);
          expect((yield* Queue.take(polls)).status).toBe("dirty");
        }
        expect(publishedCount).toBe(0);

        yield* fs.writeFileString(metaFile, rcloneVfsMeta(false, 13));
        yield* TestClock.adjust(500);
        expect((yield* Queue.take(polls)).status).toBe("clean");
        yield* TestClock.adjust(500);
        expect((yield* Queue.take(polls)).status).toBe("clean");
        expect(yield* Fiber.join(watcher)).toEqual({ outcome: "published" });
        expect(publishedCount).toBe(1);
        // Replay backup is cleaned up only after upload confirmation succeeds.
        expect(yield* fs.exists(replayBackupDir)).toBe(false);

        // If rclone deletes both vfs and vfsMeta without writing Dirty: false, recovery must NOT
        // publish or discard the pending bytes; finalize quarantines the preserved backup.
        const vanishedMount = paths.join(root, "case-vanished");
        const vanishedCache = writableCacheDirFor(paths, vanishedMount);
        const vanishedBackup = writableReplayBackupDirFor(paths, vanishedMount, root);
        yield* fs.makeDirectory(`${vanishedCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${vanishedCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${vanishedCache}/vfs/r2/bucket/outputs/lost.txt`, "precious");
        yield* fs.writeFileString(
          `${vanishedCache}/vfsMeta/r2/bucket/outputs/lost.txt`,
          rcloneVfsMeta(true, 8),
        );
        const preparedVanished = yield* prepareWritableCacheDir(vanishedCache, vanishedMount, root);
        expect(preparedVanished.hadPendingDirty).toBe(true);
        // Simulate rclone removing both cache files after failing to reopen the dirty item.
        yield* fs.remove(`${vanishedCache}/vfs/r2/bucket/outputs/lost.txt`);
        yield* fs.remove(`${vanishedCache}/vfsMeta/r2/bucket/outputs/lost.txt`);

        let vanishedPublished = 0;
        const vanishedCorrupt: Array<ReadonlyArray<string>> = [];
        const vanishedOutcome = yield* runWritableRecoveryWatcher({
          cacheDir: vanishedCache,
          mountPath: vanishedMount,
          expectedDirtySizes: preparedVanished.expectedDirtySizes,
          replayBackupDir: vanishedBackup,
          isHealthy: () => Effect.succeed(true),
          onClean: () => Effect.sync(() => void (vanishedPublished += 1)),
          onCorrupt: (files) => Effect.sync(() => void vanishedCorrupt.push(files)),
        });
        expect(vanishedOutcome).toEqual({
          outcome: "corrupt",
          dirtyFiles: ["r2/bucket/outputs/lost.txt"],
        });
        expect(vanishedPublished).toBe(0);
        expect(vanishedCorrupt).toEqual([["r2/bucket/outputs/lost.txt"]]);

        const finalizedVanished = yield* finalizeWritableCacheDir(
          vanishedCache,
          vanishedMount,
          root,
        );
        expect(finalizedVanished.status).toBe("corrupt");
        if (finalizedVanished.status === "corrupt") {
          expect(
            yield* fs.readFileString(
              `${finalizedVanished.recovery}/vfs/r2/bucket/outputs/lost.txt`,
            ),
          ).toBe("precious");
          expect(
            yield* fs.exists(writableRecoveryMarkerFor(paths, vanishedMount, "cache", root)),
          ).toBe(true);
        }
        expect(
          yield* Effect.flip(prepareWritableCacheDir(vanishedCache, vanishedMount, root)),
        ).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });

        // Multi-file recovery: once A is confirmed Dirty: false, its confirmation is persisted
        // durably in the replay backup so subsequent eviction of A while B is still dirty never
        // falsely quarantines the mount across renewal or restart.
        const multiMount = paths.join(root, "case-multi");
        const multiCache = writableCacheDirFor(paths, multiMount);
        const multiBackup = writableReplayBackupDirFor(paths, multiMount, root);
        yield* fs.makeDirectory(`${multiCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${multiCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${multiCache}/vfs/r2/bucket/outputs/a.txt`, "alpha");
        yield* fs.writeFileString(
          `${multiCache}/vfsMeta/r2/bucket/outputs/a.txt`,
          rcloneVfsMeta(true, 5),
        );
        yield* fs.writeFileString(`${multiCache}/vfs/r2/bucket/outputs/b.txt`, "bravo");
        yield* fs.writeFileString(
          `${multiCache}/vfsMeta/r2/bucket/outputs/b.txt`,
          rcloneVfsMeta(true, 5),
        );
        const preparedMulti = yield* prepareWritableCacheDir(multiCache, multiMount, root);
        expect(preparedMulti.hadPendingDirty).toBe(true);

        // File A uploads and transitions to Dirty: false while B remains dirty.
        yield* fs.writeFileString(
          `${multiCache}/vfsMeta/r2/bucket/outputs/a.txt`,
          rcloneVfsMeta(false, 5),
        );
        let multiHealthy = true;
        const multiPolls = yield* Queue.unbounded<WritableCacheState>();
        const multiWatcher = yield* runWritableRecoveryWatcher({
          cacheDir: multiCache,
          mountPath: multiMount,
          recoveryParentDir: root,
          expectedDirtySizes: preparedMulti.expectedDirtySizes,
          replayBackupDir: multiBackup,
          isHealthy: () => Effect.sync(() => multiHealthy),
          onClean: () => Effect.die("should not publish while B is dirty"),
          onCorrupt: () => Effect.die("unexpected corrupt"),
          onPoll: (state) => Queue.offer(multiPolls, state).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        expect((yield* Queue.take(multiPolls)).status).toBe("dirty");

        // Now rclone evicts A from the cache, then credential renewal stops the mount.
        yield* fs.remove(`${multiCache}/vfs/r2/bucket/outputs/a.txt`);
        yield* fs.remove(`${multiCache}/vfsMeta/r2/bucket/outputs/a.txt`);
        multiHealthy = false;
        yield* TestClock.adjust(500);
        expect(yield* Fiber.join(multiWatcher)).toEqual({ outcome: "unhealthy" });

        // Finalize and restart must still see dirty B (not falsely quarantine evicted A).
        const finalizedMulti = yield* finalizeWritableCacheDir(multiCache, multiMount, root);
        expect(finalizedMulti.status).toBe("dirty");
        const preparedMulti2 = yield* prepareWritableCacheDir(multiCache, multiMount, root);
        expect(preparedMulti2.hadPendingDirty).toBe(true);
        expect([...preparedMulti2.expectedDirtySizes.entries()]).toEqual([
          ["r2/bucket/outputs/b.txt", 5],
        ]);

        // Finish uploading B and confirm clean publication & backup retirement.
        yield* fs.writeFileString(
          `${multiCache}/vfsMeta/r2/bucket/outputs/b.txt`,
          rcloneVfsMeta(false, 5),
        );
        let multiPublished = 0;
        const multiPolls2 = yield* Queue.unbounded<WritableCacheState>();
        const multiWatcher2 = yield* runWritableRecoveryWatcher({
          cacheDir: multiCache,
          mountPath: multiMount,
          recoveryParentDir: root,
          expectedDirtySizes: preparedMulti2.expectedDirtySizes,
          replayBackupDir: multiBackup,
          isHealthy: () => Effect.succeed(true),
          onClean: () => Effect.sync(() => void (multiPublished += 1)),
          onCorrupt: () => Effect.die("unexpected corrupt"),
          onPoll: (state) => Queue.offer(multiPolls2, state).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        expect((yield* Queue.take(multiPolls2)).status).toBe("clean");
        yield* TestClock.adjust(500);
        expect((yield* Queue.take(multiPolls2)).status).toBe("clean");
        expect(yield* Fiber.join(multiWatcher2)).toEqual({ outcome: "published" });
        expect(multiPublished).toBe(1);
        expect(yield* fs.exists(multiBackup)).toBe(false);

        // Failed backup retirement must refuse publication, and stale backups with same filename &
        // size must be refreshed with newer bytes (FIRST -> LATER) instead of reused blindly.
        const staleParent = paths.join(root, "stale-parent");
        yield* fs.makeDirectory(staleParent, { recursive: true });
        const staleMount = paths.join(staleParent, "case-stale");
        const staleCache = writableCacheDirFor(paths, staleMount);
        const staleBackup = writableReplayBackupDirFor(paths, staleMount, staleParent);
        yield* fs.makeDirectory(`${staleCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${staleCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${staleCache}/vfs/r2/bucket/outputs/doc.txt`, "FIRST");
        yield* fs.writeFileString(
          `${staleCache}/vfsMeta/r2/bucket/outputs/doc.txt`,
          rcloneVfsMeta(true, 5),
        );
        const preparedFirst = yield* prepareWritableCacheDir(staleCache, staleMount, staleParent);
        // Simulate same-size overwrite (FIRST -> LATER) while a stale backup still holds FIRST.
        yield* fs.writeFileString(`${staleCache}/vfs/r2/bucket/outputs/doc.txt`, "LATER");
        const preparedLater = yield* prepareWritableCacheDir(staleCache, staleMount, staleParent);
        expect(preparedLater.hadPendingDirty).toBe(true);
        expect(yield* fs.readFileString(`${staleBackup}/vfs/r2/bucket/outputs/doc.txt`)).toBe(
          "LATER",
        );

        // Confirm upload on poll 1, then make parent read-only before poll 2 so atomic retirement
        // fails: watcher must refuse publication and report corrupt.
        yield* fs.writeFileString(
          `${staleCache}/vfsMeta/r2/bucket/outputs/doc.txt`,
          rcloneVfsMeta(false, 5),
        );
        let stalePublished = 0;
        const staleCorrupt: Array<ReadonlyArray<string>> = [];
        const stalePolls = yield* Queue.unbounded<WritableCacheState>();
        const staleWatcher = yield* runWritableRecoveryWatcher({
          cacheDir: staleCache,
          mountPath: staleMount,
          recoveryParentDir: staleParent,
          expectedDirtySizes: preparedFirst.expectedDirtySizes,
          replayBackupDir: staleBackup,
          isHealthy: () => Effect.succeed(true),
          onClean: () => Effect.sync(() => void (stalePublished += 1)),
          onCorrupt: (files) => Effect.sync(() => void staleCorrupt.push(files)),
          onPoll: (state) => Queue.offer(stalePolls, state).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        expect((yield* Queue.take(stalePolls)).status).toBe("clean");
        yield* fs.chmod(staleParent, 0o555);
        yield* Effect.gen(function* () {
          yield* TestClock.adjust(500);
          expect((yield* Queue.take(stalePolls)).status).toBe("clean");
          const outcome = yield* Fiber.join(staleWatcher);
          expect(outcome).toEqual({
            outcome: "corrupt",
            dirtyFiles: ["<replay-backup-retirement-failed>"],
          });
          expect(stalePublished).toBe(0);
          expect(staleCorrupt).toEqual([["<replay-backup-retirement-failed>"]]);
        }).pipe(Effect.ensuring(fs.chmod(staleParent, 0o700).pipe(Effect.ignore)));

        // Reclaim abandoned mount-specific staging dirs without touching sibling slugs.
        const reclaimMount = paths.join(root, "case-reclaim");
        const reclaimSibling = paths.join(root, "case-reclaim-east");
        const abandonedOwn = paths.join(
          root,
          `${writableReplayStagePrefixFor(paths, reclaimMount)}999`,
        );
        const siblingStage = paths.join(
          root,
          `${writableReplayStagePrefixFor(paths, reclaimSibling)}999`,
        );
        yield* fs.makeDirectory(abandonedOwn, { recursive: true });
        yield* fs.writeFileString(paths.join(abandonedOwn, "leftover.bin"), "junk");
        yield* fs.makeDirectory(siblingStage, { recursive: true });
        yield* fs.writeFileString(paths.join(siblingStage, "keep.bin"), "keep");
        yield* prepareWritableCacheDir(
          writableCacheDirFor(paths, reclaimMount),
          reclaimMount,
          root,
        );
        expect(yield* fs.exists(abandonedOwn)).toBe(false);
        expect(yield* fs.exists(siblingStage)).toBe(true);

        // Multi-chunk byte comparison (>256 KiB) + metadata-only update must NOT recopy identical
        // data payloads, while a late-chunk data change still refreshes the backup.
        const chunkMount = paths.join(root, "case-chunked");
        const chunkCache = writableCacheDirFor(paths, chunkMount);
        const chunkBackup = writableReplayBackupDirFor(paths, chunkMount, root);
        yield* fs.makeDirectory(`${chunkCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${chunkCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        const payload = new Uint8Array(600 * 1024).fill(0x61);
        yield* fs.writeFile(`${chunkCache}/vfs/r2/bucket/outputs/big.bin`, payload);
        yield* fs.writeFileString(
          `${chunkCache}/vfsMeta/r2/bucket/outputs/big.bin`,
          rcloneVfsMeta(true, payload.length),
        );
        yield* prepareWritableCacheDir(chunkCache, chunkMount, root);

        // Update only ATime in metadata: data must NOT be recopied.
        yield* fs.writeFileString(
          `${chunkCache}/vfsMeta/r2/bucket/outputs/big.bin`,
          JSON.stringify({
            ModTime: "2026-12-18T12:00:00Z",
            ATime: "2026-12-18T12:05:00Z",
            Size: payload.length,
            Rs: [{ Pos: 0, Size: payload.length }],
            Fingerprint: `${payload.length},2026-12-18T12:00:00Z`,
            Dirty: true,
          }),
        );
        const copiedTargets: Array<string> = [];
        const trackingFs: FileSystem.FileSystem = {
          ...fs,
          copyFile: (fromPath, toPath) =>
            Effect.sync(() => void copiedTargets.push(toPath)).pipe(
              Effect.andThen(fs.copyFile(fromPath, toPath)),
            ),
        };
        yield* prepareWritableCacheDir(chunkCache, chunkMount, root).pipe(
          Effect.provideService(FileSystem.FileSystem, trackingFs),
        );
        expect(copiedTargets).toHaveLength(1);
        expect(copiedTargets[0]).toContain("/vfsMeta/");

        // Mutate a single byte near the end of the third chunk: backup data must refresh.
        payload[payload.length - 1] = 0x62;
        yield* fs.writeFile(`${chunkCache}/vfs/r2/bucket/outputs/big.bin`, payload);
        yield* prepareWritableCacheDir(chunkCache, chunkMount, root);
        const refreshedBackup = yield* fs.readFile(`${chunkBackup}/vfs/r2/bucket/outputs/big.bin`);
        expect(refreshedBackup[refreshedBackup.length - 1]).toBe(0x62);

        // Failed confirmation persistence in prepareWritableCacheDir must refuse replay rather than
        // ignoring the failure and allowing rclone to evict the unpersisted confirmation.
        const confirmFailParent = paths.join(root, "confirm-fail-parent");
        yield* fs.makeDirectory(confirmFailParent, { recursive: true });
        const confirmFailMount = paths.join(confirmFailParent, "case-confirm-fail");
        const confirmFailCache = writableCacheDirFor(paths, confirmFailMount);
        yield* fs.makeDirectory(`${confirmFailCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${confirmFailCache}/vfsMeta/r2/bucket/outputs`, {
          recursive: true,
        });
        yield* fs.writeFileString(`${confirmFailCache}/vfs/r2/bucket/outputs/a.txt`, "alpha");
        yield* fs.writeFileString(
          `${confirmFailCache}/vfsMeta/r2/bucket/outputs/a.txt`,
          rcloneVfsMeta(true, 5),
        );
        yield* fs.writeFileString(`${confirmFailCache}/vfs/r2/bucket/outputs/b.txt`, "bravo");
        yield* fs.writeFileString(
          `${confirmFailCache}/vfsMeta/r2/bucket/outputs/b.txt`,
          rcloneVfsMeta(true, 5),
        );
        yield* prepareWritableCacheDir(confirmFailCache, confirmFailMount, confirmFailParent);
        yield* fs.writeFileString(
          `${confirmFailCache}/vfsMeta/r2/bucket/outputs/a.txt`,
          rcloneVfsMeta(false, 5),
        );
        yield* fs.chmod(confirmFailParent, 0o555);
        yield* Effect.gen(function* () {
          const refused = yield* Effect.flip(
            prepareWritableCacheDir(confirmFailCache, confirmFailMount, confirmFailParent),
          );
          expect(refused).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: false });
        }).pipe(Effect.ensuring(fs.chmod(confirmFailParent, 0o700).pipe(Effect.ignore)));

        // An injected I/O error from fs.exists on the backup metadata path must also refuse replay
        // instead of treating the error as "not found" and skipping confirmation persistence.
        const confirmFailBackup = writableReplayBackupDirFor(
          paths,
          confirmFailMount,
          confirmFailParent,
        );
        const backupMetaA = `${confirmFailBackup}/vfsMeta/r2/bucket/outputs/a.txt`;
        const failingExistsFs: FileSystem.FileSystem = {
          ...fs,
          exists: (p) =>
            p === backupMetaA
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "exists",
                    description: "EIO",
                  }),
                )
              : fs.exists(p),
        };
        const refusedOnExistsError = yield* Effect.flip(
          prepareWritableCacheDir(confirmFailCache, confirmFailMount, confirmFailParent).pipe(
            Effect.provideService(FileSystem.FileSystem, failingExistsFs),
          ),
        );
        expect(refusedOnExistsError).toMatchObject({
          _tag: "SandboxFilesRecoveryError",
          fatal: false,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "isolates fatal outputs recovery errors in daemon mode while propagating them in project mode",
    () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const unflushed: Array<string> = [];
        const deps: SandboxFilesDeps = {
          mount: (options) =>
            Effect.gen(function* () {
              if (options.mode === "read-write") {
                return yield* new SandboxFilesRecoveryError({
                  path: options.path ?? "",
                  detail: "corrupt cache",
                  fatal: true,
                });
              }
              events.push(`mount ${options.path}`);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => void events.push(`unmount ${options.path}`)),
              );
              return options.path ?? "";
            }),
          fetchCredentials: (m) =>
            Effect.succeed(
              credentialsExpiringAt(HOUR, m.path, m.mode === "read-write" ? "outputs" : "files"),
            ),
          onUnflushedExit: (m, status) =>
            Effect.sync(() => void unflushed.push(`${m.path}:${status}`)),
        };

        // Default daemon mode: outputs fails fatal, read-only files/ and projects/ remain mounted.
        const daemon = yield* runSandboxFiles(deps).pipe(Effect.forkChild);
        yield* TestClock.adjust(0);
        expect(events).toEqual(["mount /mnt/plana/files", "mount /mnt/plana/projects"]);
        expect(unflushed).toEqual(["/mnt/plana/outputs:corrupt"]);
        yield* Fiber.interrupt(daemon);

        // Default daemon mode: a fatal read-only guard failure on files/ isolates only files/ and
        // keeps outputs/ and projects/ active.
        const roEvents: Array<string> = [];
        const roUnflushed: Array<string> = [];
        const roFailDeps: SandboxFilesDeps = {
          mount: (options) =>
            Effect.gen(function* () {
              if (options.path === "/mnt/plana/files") {
                return yield* new SandboxFilesRecoveryError({
                  path: options.path,
                  detail: "guard unavailable",
                  fatal: true,
                });
              }
              roEvents.push(`mount ${options.path}`);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => void roEvents.push(`unmount ${options.path}`)),
              );
              return options.path ?? "";
            }),
          fetchCredentials: (m) =>
            Effect.succeed(
              credentialsExpiringAt(HOUR, m.path, m.mode === "read-write" ? "outputs" : "files"),
            ),
          onUnflushedExit: (m, status) =>
            Effect.sync(() => void roUnflushed.push(`${m.path}:${status}`)),
        };
        const roDaemon = yield* runSandboxFiles(roFailDeps).pipe(Effect.forkChild);
        yield* TestClock.adjust(0);
        expect(roEvents).toEqual(["mount /mnt/plana/outputs", "mount /mnt/plana/projects"]);
        expect(roUnflushed).toEqual([]);
        yield* Fiber.interrupt(roDaemon);

        // Single-project mode: fatal recovery error fails runSandboxFiles (non-zero exit).
        const slug = yield* decodeProjectSlug("case-1");
        const projectFailure = yield* Effect.flip(runSandboxFiles(deps, slug));
        expect(projectFailure).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });
      }),
  );

  it.effect("preserves unexpected local files inside a guard target instead of deleting them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const mountPath = paths.join(root, "outputs");
      const guardDir = yield* fs.makeTempDirectory({
        directory: root,
        prefix: writableGuardPrefixFor(paths, mountPath),
      });
      const mountTarget = paths.join(guardDir, "mount");
      yield* fs.makeDirectory(mountTarget);
      yield* fs.writeFileString(paths.join(mountTarget, "stray.csv"), "a,b\n1,2\n");

      const result = yield* cleanupGuardTarget(guardDir, mountTarget, mountPath, root);
      expect(result.preserved).toBe(true);
      if (result.preserved) {
        expect(yield* fs.readFileString(paths.join(result.recovery, "stray.csv"))).toBe(
          "a,b\n1,2\n",
        );
        expect(yield* fs.exists(writableRecoveryMarkerFor(paths, mountPath, "guard"))).toBe(true);
      }

      // Corrupt cache quarantine followed by guard cleanup must keep separate recovery markers so
      // reconciling only the guard files never unblocks mounting while the cache is unreconciled.
      const bothMount = paths.join(root, "case-both");
      const bothCache = writableCacheDirFor(paths, bothMount);
      yield* fs.makeDirectory(`${bothCache}/vfs/r2/bucket/outputs`, { recursive: true });
      yield* fs.writeFileString(`${bothCache}/vfs/r2/bucket/outputs/orphan.bin`, "cache-bytes");
      const bothGuardDir = yield* fs.makeTempDirectory({
        directory: root,
        prefix: writableGuardPrefixFor(paths, bothMount),
      });
      const bothGuardMount = paths.join(bothGuardDir, "mount");
      yield* fs.makeDirectory(bothGuardMount);
      yield* fs.writeFileString(paths.join(bothGuardMount, "stray.txt"), "guard-bytes");

      const cacheFinalized = yield* finalizeWritableCacheDir(bothCache, bothMount, root);
      expect(cacheFinalized.status).toBe("corrupt");
      const guardFinalized = yield* cleanupGuardTarget(
        bothGuardDir,
        bothGuardMount,
        bothMount,
        root,
      );
      expect(guardFinalized.preserved).toBe(true);
      const cacheMarker = writableRecoveryMarkerFor(paths, bothMount, "cache", root);
      const guardMarker = writableRecoveryMarkerFor(paths, bothMount, "guard", root);
      expect(yield* fs.exists(cacheMarker)).toBe(true);
      expect(yield* fs.exists(guardMarker)).toBe(true);

      // Recovery markers for `case-both` must not collide with sibling slugs `cache-case-both` or
      // `guard-case-both` (which share the same project-outputs parent directory).
      for (const sibling of ["cache-case-both", "guard-case-both"]) {
        const siblingMount = paths.join(root, sibling);
        const siblingCache = writableCacheDirFor(paths, siblingMount);
        expect(yield* inspectWritablePendingState(siblingCache, siblingMount, root)).toBe("clean");
        expect(
          (yield* prepareWritableCacheDir(siblingCache, siblingMount, root)).hadPendingDirty,
        ).toBe(false);
      }

      // Removing only the guard marker still leaves the cache marker blocking remounting.
      yield* fs.remove(guardMarker);
      expect(yield* inspectWritablePendingState(bothCache, bothMount, root)).toBe("corrupt");
      expect(yield* Effect.flip(prepareWritableCacheDir(bothCache, bothMount, root))).toMatchObject(
        {
          _tag: "SandboxFilesRecoveryError",
          fatal: true,
        },
      );

      // Only after both markers are reconciled and removed does preparation succeed.
      yield* fs.remove(cacheMarker);
      expect(yield* inspectWritablePendingState(bothCache, bothMount, root)).toBe("clean");
      expect((yield* prepareWritableCacheDir(bothCache, bothMount, root)).hadPendingDirty).toBe(
        false,
      );

      // Previous kind-prefixed markers (`.recovery-required-cache-<slug>.json` and
      // `.recovery-required-guard-<slug>.json`) still block their recorded mount while using the
      // persisted `mount` field so `cache-<slug>` / `guard-<slug>` are never falsely blocked.
      for (const kind of ["cache", "guard"] as const) {
        const prevMount = paths.join(root, "case-prev");
        const prevCache = writableCacheDirFor(paths, prevMount);
        const prevMarker = paths.join(root, `.recovery-required-${kind}-case-prev.json`);
        yield* fs.writeFileString(
          prevMarker,
          JSON.stringify({
            mount: prevMount,
            recovery: paths.join(root, `.dirty-cache-recovery-1-${kind}`),
            dirtyFiles: ["file.txt"],
            recordedAtMs: 1,
          }),
        );
        expect(yield* inspectWritablePendingState(prevCache, prevMount, root)).toBe("corrupt");
        expect(
          yield* Effect.flip(prepareWritableCacheDir(prevCache, prevMount, root)),
        ).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });

        const collidingSibling = paths.join(root, `${kind}-case-prev`);
        const siblingCache = writableCacheDirFor(paths, collidingSibling);
        expect(yield* inspectWritablePendingState(siblingCache, collidingSibling, root)).toBe(
          "clean",
        );
        expect(
          (yield* prepareWritableCacheDir(siblingCache, collidingSibling, root)).hadPendingDirty,
        ).toBe(false);
        yield* fs.remove(prevMarker);
      }

      // Invalid or unrelated `mount` ownership inside legacy or previous markers must fail closed
      // (only a valid colliding alternate owner that could have generated that filename is ignored).
      for (const badOwner of ["", "/unrelated/mount", paths.join(root, "other-slug")]) {
        const targetMount = paths.join(root, "case-invalid");
        const targetCache = writableCacheDirFor(paths, targetMount);
        for (const markerName of [
          ".recovery-required-case-invalid.json",
          ".recovery-required-cache-case-invalid.json",
          ".recovery-required-guard-case-invalid.json",
        ]) {
          const badMarker = paths.join(root, markerName);
          yield* fs.writeFileString(
            badMarker,
            JSON.stringify({
              mount: badOwner,
              recovery: paths.join(root, ".dirty-cache-recovery-1"),
              dirtyFiles: ["file.txt"],
              recordedAtMs: 1,
            }),
          );
          expect(yield* inspectWritablePendingState(targetCache, targetMount, root)).toBe(
            "corrupt",
          );
          expect(
            yield* Effect.flip(prepareWritableCacheDir(targetCache, targetMount, root)),
          ).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });
          yield* fs.remove(badMarker);
        }
      }

      // Duplicate or escaped-duplicate `mount` keys (and BOM-prefixed markers) must also fail
      // closed even when the last key names the valid colliding alternate mount.
      {
        const dupMount = paths.join(root, "case-dup");
        const dupCache = writableCacheDirFor(paths, dupMount);
        const altMount = paths.join(root, "cache-case-dup");
        const dupMarker = paths.join(root, ".recovery-required-cache-case-dup.json");
        for (const rawPayload of [
          `{"mount":${JSON.stringify(dupMount)},"mount":${JSON.stringify(altMount)}}`,
          `{"mount":${JSON.stringify(dupMount)},"\\u006dount":${JSON.stringify(altMount)}}`,
          `{"Mount":${JSON.stringify(dupMount)},"mount":${JSON.stringify(altMount)}}`,
        ]) {
          expect(parseStrictRecoveryMarkerMount(rawPayload)).toBeUndefined();
          yield* fs.writeFileString(dupMarker, rawPayload);
          expect(yield* inspectWritablePendingState(dupCache, dupMount, root)).toBe("corrupt");
          expect(
            yield* Effect.flip(prepareWritableCacheDir(dupCache, dupMount, root)),
          ).toMatchObject({ _tag: "SandboxFilesRecoveryError", fatal: true });
          yield* fs.remove(dupMarker);
        }
        const bomMarkerPayload = new TextEncoder().encode(JSON.stringify({ mount: altMount }));
        const bomMarkerBytes = new Uint8Array(3 + bomMarkerPayload.length);
        bomMarkerBytes.set([0xef, 0xbb, 0xbf], 0);
        bomMarkerBytes.set(bomMarkerPayload, 3);
        yield* fs.writeFile(dupMarker, bomMarkerBytes);
        expect(yield* inspectWritablePendingState(dupCache, dupMount, root)).toBe("corrupt");
        expect(yield* Effect.flip(prepareWritableCacheDir(dupCache, dupMount, root))).toMatchObject(
          { _tag: "SandboxFilesRecoveryError", fatal: true },
        );
        yield* fs.remove(dupMarker);
      }

      // If marker creation fails (e.g. ENOSPC / unwritable parent), residual files in the guard
      // directory still block subsequent prepareWritableCacheDir on restart.
      const roParent = paths.join(root, "ro-guard-parent");
      const roMountPath = paths.join(roParent, "case-5");
      yield* fs.makeDirectory(roParent, { recursive: true });
      const roGuardDir = yield* fs.makeTempDirectory({
        directory: roParent,
        prefix: writableGuardPrefixFor(paths, roMountPath),
      });
      const roMountTarget = paths.join(roGuardDir, "mount");
      yield* fs.makeDirectory(roMountTarget);
      yield* fs.writeFileString(paths.join(roMountTarget, "stray.txt"), "important");
      yield* fs.chmod(roParent, 0o555);
      yield* Effect.gen(function* () {
        const roCleanup = yield* cleanupGuardTarget(
          roGuardDir,
          roMountTarget,
          roMountPath,
          roParent,
        );
        expect(roCleanup.preserved).toBe(true);
        const restartBlocked = yield* Effect.flip(
          prepareWritableCacheDir(writableCacheDirFor(paths, roMountPath), roMountPath, roParent),
        );
        expect(restartBlocked).toMatchObject({
          _tag: "SandboxFilesRecoveryError",
          fatal: true,
        });
      }).pipe(Effect.ensuring(fs.chmod(roParent, 0o700).pipe(Effect.ignore)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reports unflushed exit on interrupt when a pre-existing dirty cache fails initial credentials",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const mountPath = paths.join(root, "case-1");
        const cacheDir = writableCacheDirFor(paths, mountPath);
        yield* fs.makeDirectory(`${cacheDir}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${cacheDir}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${cacheDir}/vfs/r2/bucket/outputs/pending.txt`, "unsaved");
        yield* fs.writeFileString(
          `${cacheDir}/vfsMeta/r2/bucket/outputs/pending.txt`,
          rcloneVfsMeta(true, 7),
        );

        const unflushed: Array<string> = [];
        const harness = makeHarness(
          () => Effect.fail(new SandboxFilesCredentialsError({ detail: "HTTP 403", denied: true })),
          {
            inspectPendingState: () =>
              inspectWritablePendingState(cacheDir, mountPath, root).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, paths),
              ),
            onUnflushedExit: (status) => unflushed.push(status),
          },
        );
        const fiber = yield* supervise(harness, { ...outputsMount, path: mountPath });
        yield* Fiber.interrupt(fiber);
        expect(unflushed).toEqual(["dirty"]);

        // Clean (empty) cache with initial 403 still exits cleanly on interrupt.
        const cleanMountPath = paths.join(root, "case-clean");
        const cleanCacheDir = writableCacheDirFor(paths, cleanMountPath);
        const cleanUnflushed: Array<string> = [];
        const cleanHarness = makeHarness(
          () => Effect.fail(new SandboxFilesCredentialsError({ detail: "HTTP 403", denied: true })),
          {
            inspectPendingState: () =>
              inspectWritablePendingState(cleanCacheDir, cleanMountPath, root).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, paths),
              ),
            onUnflushedExit: (status) => cleanUnflushed.push(status),
          },
        );
        const cleanFiber = yield* supervise(cleanHarness, {
          ...outputsMount,
          path: cleanMountPath,
        });
        yield* Fiber.interrupt(cleanFiber);
        expect(cleanUnflushed).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reserves read-only mount paths including stale symlinks so outages reject local writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const filesPath = paths.join(root, "files");
        const staleTarget = yield* fs.makeTempDirectoryScoped({
          directory: root,
          prefix: ".guard-files.",
        });
        const staleMount = paths.join(staleTarget, "mount");
        yield* fs.makeDirectory(staleMount);
        // Simulate a stale symlink left behind after SIGKILL pointing to an old guard target.
        yield* fs.symlink(staleMount, filesPath);

        yield* reserveMountPath(filesPath);
        expect(yield* Effect.isFailure(fs.writeFileString(`${filesPath}/stray.txt`, "x"))).toBe(
          true,
        );
        expect(
          yield* Effect.isFailure(fs.makeDirectory(`${filesPath}/sub`, { recursive: true })),
        ).toBe(true);

        // Publish a guarded mount target and verify closing it withdraws back to unavailable.
        const activeTarget = yield* fs.makeTempDirectoryScoped({
          directory: root,
          prefix: ".guard-files.",
        });
        const activeMount = paths.join(activeTarget, "mount");
        yield* fs.makeDirectory(activeMount);
        yield* fs.writeFileString(`${activeMount}/doc.txt`, "company-doc");
        const scope = yield* Scope.make();
        yield* publishOutputs(filesPath, activeMount).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
        expect(yield* fs.readFileString(`${filesPath}/doc.txt`)).toBe("company-doc");
        yield* Scope.close(scope, Exit.void);
        expect(yield* Effect.isFailure(fs.writeFileString(`${filesPath}/stray.txt`, "x"))).toBe(
          true,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "blocks internal rclone restarts for a registered guard target so supervisor revalidates cache",
    () =>
      Effect.gen(function* () {
        const spawned: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        const baseSpawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (command._tag === "StandardCommand") {
              spawned.push({
                command: command.command,
                args: command.args.map((arg) =>
                  typeof arg === "string" ? arg : Redacted.value(arg),
                ),
              });
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(100),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(0),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const registry = makeSingleShotRcloneRegistry();
        const guarded = wrapRcloneSpawner(baseSpawner, {
          registry,
          pdeathsig: { pid: () => 4242 },
        });
        const target = "/mnt/plana/.guard-outputs.abc123/mount";
        const mountCmd = ChildProcess.make("rclone", [
          "mount",
          "r2:bucket/outputs",
          target,
          "--cache-dir",
          "/mnt/plana/.cache-outputs",
        ]);

        let restartBlockedCount = 0;
        const mountScope = yield* Scope.make();
        yield* registry
          .register(target, () => Effect.sync(() => void (restartBlockedCount += 1)))
          .pipe(Effect.provideService(Scope.Scope, mountScope));

        // First spawn succeeds and applies the pdeathsig wrapper.
        yield* guarded.spawn(mountCmd).pipe(Effect.provideService(Scope.Scope, mountScope));
        expect(spawned).toHaveLength(1);
        expect(spawned[0]!.command).toBe("/usr/bin/python3");
        expect(spawned[0]!.args.slice(0, 3)).toEqual(["-c", RCLONE_PDEATHSIG_PYTHON, "4242"]);
        expect(spawned[0]!.args[3]).toBe("mount");
        expect(restartBlockedCount).toBe(0);

        // Simulated Alchemy internal crash-restart on the same guard target is refused without
        // launching a second rclone process and notifies the supervisor to run recovery.
        const secondAttempt = yield* guarded
          .spawn(mountCmd)
          .pipe(Effect.provideService(Scope.Scope, mountScope), Effect.result);
        expect(Result.isFailure(secondAttempt)).toBe(true);
        expect(spawned).toHaveLength(1);
        expect(restartBlockedCount).toBe(1);

        // Closing the mount scope cleans up the registry entry.
        yield* Scope.close(mountScope, Exit.void);
        expect(registry.tryAcquire(target)).toEqual({ allowed: true });
      }),
  );

  it("matches only orphaned rclone processes and guard FUSE mounts for the target mount", () => {
    const directory = "/mnt/plana/project-outputs";
    const guardPrefix = ".guard-case-1.";
    const cacheDir = `${directory}/.cache-case-1`;
    const guardTarget = `${directory}/.guard-case-1.abcDEF/mount`;
    expect(
      findOrphanRclonePids(
        [
          {
            pid: 10,
            cmdline: `/usr/bin/rclone\0mount\0r2:b\0${guardTarget}\0--cache-dir\0${cacheDir}`,
          },
          {
            pid: 11,
            cmdline: `rclone\0mount\0r2:b\0${guardTarget}\0--cache-dir=${cacheDir}`,
          },
          {
            pid: 12,
            cmdline: `rclone\0mount\0r2:b\0${directory}/.guard-case-2.xyz123/mount\0--cache-dir\0${directory}/.cache-case-2`,
          },
          { pid: 13, cmdline: `node\0helper.mjs\0${cacheDir}` },
          { pid: 14, cmdline: `rclone\0copy\0${cacheDir}\0/recovery` },
          { pid: 15, cmdline: `rclone\0check\0backup:cache\0${cacheDir}` },
          {
            pid: 16,
            cmdline: `rclone\0mount\0r2:b\0/tmp/other\0--cache-dir\0${cacheDir}`,
          },
          {
            pid: 17,
            cmdline: `rclone\0mount\0r2:b\0${guardTarget}\0--cache-dir\0${directory}/.cache-case-2`,
          },
        ],
        { directory, guardPrefix, cacheDir },
      ),
    ).toEqual([10, 11]);

    // Read-only mount orphan matching (without cacheDir) still requires `mount` + exact guard target.
    expect(
      findOrphanRclonePids(
        [
          {
            pid: 20,
            cmdline:
              "/usr/bin/rclone\0mount\0r2:b/files\0/mnt/plana/.guard-files.abc123/mount\0--read-only",
          },
          {
            pid: 21,
            cmdline: "rclone\0mount\0r2:b/files\0/mnt/plana/.guard-files-extra.abc123/mount",
          },
          {
            pid: 22,
            cmdline: "rclone\0copy\0/mnt/plana/.guard-files.abc123/mount\0/tmp/backup",
          },
        ],
        { directory: "/mnt/plana", guardPrefix: ".guard-files." },
      ),
    ).toEqual([20]);

    const procMounts = [
      "overlay /mnt/plana/project-outputs/.guard-case-1.abcDEF overlay ro 0 0",
      "r2:b /mnt/plana/project-outputs/.guard-case-1.abcDEF/mount fuse.rclone rw 0 0",
      "r2:b /mnt/plana/project-outputs/.guard-case-1-east.xyz123/mount fuse.rclone rw 0 0",
      "r2:b /mnt/plana/project-outputs/.guard-case-2.def456/mount fuse.rclone rw 0 0",
    ].join("\n");
    expect(findGuardFuseMounts(procMounts, "/mnt/plana/project-outputs", ".guard-case-1.")).toEqual(
      ["/mnt/plana/project-outputs/.guard-case-1.abcDEF/mount"],
    );
    expect(RCLONE_PDEATHSIG_PYTHON).toContain("\nif os.getppid() != expected:\n");
  });

  it("maps clean SIGTERM interruption to exit 0 and dirty or fatal exits to exit 1", () => {
    const interrupted = Exit.failCause(Cause.interrupt());
    expect(sandboxFilesExitCode(Exit.void, false)).toBe(0);
    expect(sandboxFilesExitCode(interrupted, false)).toBe(0);
    expect(sandboxFilesExitCode(interrupted, true)).toBe(1);
    expect(sandboxFilesExitCode(Exit.void, true)).toBe(1);
    expect(sandboxFilesExitCode(Exit.fail("boom"), false)).toBe(1);
  });

  it.effect("serializes concurrent helpers with an exclusive per-output-path process lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const mountPath = `${root}/case-1`;
      const firstScope = yield* Scope.make();
      yield* acquireWritableMountLock(mountPath).pipe(
        Effect.provideService(Scope.Scope, firstScope),
      );

      const contender = yield* Effect.flip(acquireWritableMountLock(mountPath).pipe(Effect.scoped));
      expect(contender._tag).toBe("SandboxFilesMountLockError");

      yield* Scope.close(firstScope, Exit.void);
      yield* acquireWritableMountLock(mountPath).pipe(Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("distinguishes active FUSE mounts from read-only parent guard bind mounts in /proc/mounts", () => {
    const procMounts = [
      "overlay /mnt/plana/.guard-1 overlay ro,relatime 0 0",
      "r2:bucket/orgs/o/outputs /mnt/plana/.guard-1/mount fuse.rclone rw,nosuid 0 0",
    ].join("\n");
    expect(parseFuseMountedFromProcMounts(procMounts, "/mnt/plana/.guard-1/mount")).toBe(true);
    expect(parseFuseMountedFromProcMounts(procMounts, "/mnt/plana/.guard-1")).toBe(false);
    expect(
      parseFuseMountedFromProcMounts(
        "overlay /mnt/plana/.guard-1 overlay ro,relatime 0 0\n",
        "/mnt/plana/.guard-1/mount",
      ),
    ).toBe(false);
  });
});
