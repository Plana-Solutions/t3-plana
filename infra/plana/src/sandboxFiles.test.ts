import * as Exit from "effect/Exit";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { reserveOutputs, publishOutputs } from "@t3tools/shared/sandboxOutputs";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "@effect/vitest";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  SANDBOX_FILES_MOUNTS,
  SandboxFilesCredentialsError,
  type SandboxFilesDeps,
  type WritableCacheState,
  finalizeWritableCacheDir,
  inspectWritableCacheDir,
  superviseSandboxFilesMount,
  waitForWritableCacheClean,
} from "./sandboxFiles.ts";

const HOUR = 3_600_000;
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
  options?: { readonly cleanOnRelease?: (label: string) => boolean },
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
        return {
          path: mountOptions.path ?? "",
          wasReleasedClean: () => Effect.succeed(options?.cleanOnRelease?.(label) ?? true),
        };
      }),
    fetchCredentials: () => Effect.suspend(() => fetchCredentials(fetches++)),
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
    "serializes writable renewal by draining the previous mount before mounting the next, and fails closed on unflushed release",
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

        // When a writable mount cannot confirm writeback on release, supervision stops fail-closed
        // rather than publishing a fresh mount over preserved unuploaded writes.
        const dirtyHarness = makeHarness(
          (attempt) =>
            Effect.succeed(credentialsExpiringAt(HOUR * (attempt + 1), `d${attempt}`, "outputs")),
          { cleanOnRelease: (label) => label !== "d0" },
        );
        const dirtyFiber = yield* supervise(dirtyHarness, outputsMount);
        yield* TestClock.adjust(HOUR);
        yield* Fiber.join(dirtyFiber);
        expect(dirtyHarness.events).toEqual([
          "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ d0",
          "unmount d0",
        ]);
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
        clean: false,
        dirtyFiles: ["r2/bucket/orgs/org-1/outputs/report.pdf"],
      });

      const polls = yield* Queue.unbounded<WritableCacheState>();
      const waiting = yield* waitForWritableCacheClean(cacheDir, "/mnt/plana/outputs", {
        onPoll: (state) => Queue.offer(polls, state).pipe(Effect.asVoid),
      }).pipe(Effect.forkChild);
      expect(yield* Queue.take(polls)).toEqual({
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
      expect(yield* Queue.take(polls)).toEqual({ clean: true });
      yield* TestClock.adjust(500);
      expect(yield* Queue.take(polls)).toEqual({ clean: true });
      expect(yield* Fiber.join(waiting)).toEqual({ clean: true });

      const finalized = yield* finalizeWritableCacheDir(cacheDir, "/mnt/plana/outputs", root);
      expect(finalized).toEqual({ preserved: false });
      expect(yield* fs.exists(cacheDir)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves dirty or unconfirmed VFS cache dirs for recovery instead of deleting them",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();

        // Case 1: writeback times out with Dirty: true still set.
        const dirtyCache = yield* fs.makeTempDirectory({ directory: root, prefix: ".cache-" });
        const dirtyData = `${dirtyCache}/vfs/r2/bucket/outputs/unsaved.txt`;
        const dirtyMeta = `${dirtyCache}/vfsMeta/r2/bucket/outputs/unsaved.txt`;
        yield* fs.makeDirectory(`${dirtyCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.makeDirectory(`${dirtyCache}/vfsMeta/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(dirtyData, "important-output");
        yield* fs.writeFileString(dirtyMeta, rcloneVfsMeta(true, 16));

        const polls = yield* Queue.unbounded<WritableCacheState>();
        const waiting = yield* waitForWritableCacheClean(dirtyCache, "/mnt/plana/outputs", {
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
          clean: false,
          dirtyFiles: ["r2/bucket/outputs/unsaved.txt"],
        });

        const preserved = yield* finalizeWritableCacheDir(dirtyCache, "/mnt/plana/outputs", root);
        expect(preserved.preserved).toBe(true);
        if (preserved.preserved) {
          expect(
            yield* fs.readFileString(`${preserved.recovery}/vfs/r2/bucket/outputs/unsaved.txt`),
          ).toBe("important-output");
        }

        // Case 2: cached data file without matching vfsMeta record fails closed and is preserved.
        const orphanCache = yield* fs.makeTempDirectory({ directory: root, prefix: ".cache-" });
        yield* fs.makeDirectory(`${orphanCache}/vfs/r2/bucket/outputs`, { recursive: true });
        yield* fs.writeFileString(`${orphanCache}/vfs/r2/bucket/outputs/orphan.bin`, "bytes");
        const orphanResult = yield* finalizeWritableCacheDir(
          orphanCache,
          "/mnt/plana/outputs",
          root,
        );
        expect(orphanResult.preserved).toBe(true);
        if (orphanResult.preserved) {
          expect(
            yield* fs.readFileString(`${orphanResult.recovery}/vfs/r2/bucket/outputs/orphan.bin`),
          ).toBe("bytes");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
