#!/usr/bin/env node
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectSlug } from "@t3tools/contracts/sandbox";
import { publishOutputs } from "@t3tools/shared/sandboxOutputs";
import * as Alchemy from "alchemy";
import { Self } from "alchemy/Self";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import {
  type MountReleaseStatus,
  SANDBOX_FILES_MOUNTS,
  SandboxFilesMountLockError,
  SandboxFilesRecoveryError,
  acquireWritableMountLock,
  cleanupGuardTarget,
  fetchSandboxFilesCredentials,
  finalizeWritableCacheDir,
  findGuardFuseMounts,
  findOrphanRclonePids,
  inspectWritablePendingState,
  makeSingleShotRcloneRegistry,
  parseFuseMountedFromProcMounts,
  prepareWritableCacheDir,
  projectOutputsMount,
  reserveMountPath,
  runSandboxFiles,
  runWritableRecoveryWatcher,
  sandboxFilesConfigFromEnv,
  sandboxFilesExitCode,
  waitForWritableCacheClean,
  wrapRcloneSpawner,
  writableCacheDirFor,
  writableGuardPrefixFor,
  writableReplayBackupDirFor,
} from "./sandboxFiles.ts";

const decodeProjectSlug = Schema.decodeUnknownEffect(ProjectSlug);
const config = sandboxFilesConfigFromEnv(process.env);
let unflushedShutdown = false;
const markUnflushedShutdown = () => {
  unflushedShutdown = true;
};
const isRunningAsRoot = () => typeof process.getuid === "function" && process.getuid() === 0;
const currentProcessPid = () => process.pid;
const sendSigterm = (pid: number) => {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process already exited or cannot be signaled.
  }
};
const runtimeContext: Alchemy.BaseRuntimeContext = {
  Type: "Plana.Sandbox",
  id: "SandboxFiles",
  env: process.env,
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

const rcloneSpawnRegistry = makeSingleShotRcloneRegistry();

const GuardedRcloneSpawnerLayer = Layer.effect(
  ChildProcessSpawner,
  Effect.gen(function* () {
    const base = yield* ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const pdeathsigEnabled =
      (yield* fs.exists("/proc/self").pipe(Effect.orElseSucceed(() => false))) &&
      (yield* fs.exists("/usr/bin/python3").pipe(Effect.orElseSucceed(() => false)));
    return wrapRcloneSpawner(base, {
      registry: rcloneSpawnRegistry,
      ...(pdeathsigEnabled ? { pdeathsig: { pid: currentProcessPid } } : {}),
    });
  }),
);

const GuardedNodeServices = GuardedRcloneSpawnerLayer.pipe(Layer.provideMerge(NodeServices.layer));

const MountBucketHost = Cloudflare.R2.MountBucketLive.pipe(
  Layer.provide(Layer.succeed(Self, { Type: "Plana.Sandbox", LogicalId: "SandboxFiles" })),
  Layer.provideMerge(Layer.mergeAll(GuardedNodeServices, FetchHttpClient.layer)),
);

const runSystemCommand = Effect.fn("SandboxFiles.runSystemCommand")(function* (
  spawner: ChildProcessSpawner["Service"],
  command: string,
  args: ReadonlyArray<string>,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          extendEnv: true,
          shell: false,
          forceKillAfter: "2 seconds",
        }),
      );
      const code = yield* handle.exitCode.pipe(Effect.timeoutOption("5 seconds"));
      if (Option.isNone(code)) {
        yield* handle.kill().pipe(Effect.ignore);
        return false;
      }
      return Number(code.value) === 0;
    }),
  ).pipe(Effect.orElseSucceed(() => false));
});

const readProcRcloneEntries = Effect.fn("SandboxFiles.readProcRcloneEntries")(function* (
  fs: FileSystem.FileSystem,
) {
  const selfPid = currentProcessPid();
  const names = yield* fs
    .readDirectory("/proc")
    .pipe(Effect.orElseSucceed(() => [] as Array<string>));
  const entries: Array<{ readonly pid: number; readonly cmdline: string }> = [];
  for (const name of names) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (!Number.isSafeInteger(pid) || pid === selfPid) continue;
    const cmdline = yield* fs
      .readFileString(`/proc/${pid}/cmdline`)
      .pipe(Effect.orElseSucceed(() => ""));
    if (cmdline.length > 0) {
      entries.push({ pid, cmdline });
    }
  }
  return entries;
});

const ensureNoOrphanRclone = Effect.fn("SandboxFiles.ensureNoOrphanRclone")(function* (
  fs: FileSystem.FileSystem,
  spawner: ChildProcessSpawner["Service"],
  directory: string,
  guardPrefix: string,
  mountPath: string,
  cacheDir?: string,
) {
  const hasProc = yield* fs.exists("/proc/mounts").pipe(Effect.orElseSucceed(() => false));
  if (!hasProc) return;

  const inspect = Effect.gen(function* () {
    const [entries, procMounts] = yield* Effect.all([
      readProcRcloneEntries(fs),
      fs.readFileString("/proc/mounts").pipe(Effect.orElseSucceed(() => "")),
    ]);
    return {
      pids: findOrphanRclonePids(entries, {
        directory,
        guardPrefix,
        ...(cacheDir !== undefined ? { cacheDir } : {}),
      }),
      mounts: findGuardFuseMounts(procMounts, directory, guardPrefix),
    };
  });

  let current = yield* inspect;
  if (current.pids.length === 0 && current.mounts.length === 0) return;

  yield* Effect.logWarning(
    "Found orphaned rclone process or FUSE mount for sandbox guard; terminating before reuse",
    { mount: mountPath, cacheDir, pids: current.pids, mounts: current.mounts },
  );
  for (const pid of current.pids) {
    sendSigterm(pid);
  }
  for (const staleMount of current.mounts) {
    const unmounted =
      (yield* runSystemCommand(spawner, "fusermount3", ["-u", staleMount])) ||
      (yield* runSystemCommand(spawner, "fusermount3", ["-uz", staleMount])) ||
      (yield* runSystemCommand(spawner, "umount", ["-l", staleMount]));
    if (!unmounted) {
      yield* Effect.logWarning("Could not unmount orphaned guard FUSE mount", {
        mount: mountPath,
        staleMount,
      });
    }
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    yield* Effect.sleep("250 millis");
    current = yield* inspect;
    if (current.pids.length === 0 && current.mounts.length === 0) return;
  }
  return yield* new SandboxFilesMountLockError({
    path: mountPath,
    detail: `Orphaned rclone process (${current.pids.join(",") || "none"}) or mount (${current.mounts.join(",") || "none"}) still holds ${cacheDir ?? mountPath}`,
  });
});

const program = Effect.gen(function* () {
  if (!config) {
    return yield* Effect.logInfo("PLANA_PROJECT_FILES_URL/TOKEN not set; no files to mount");
  }
  const [, , flag, slug] = process.argv;
  if (flag !== undefined && (flag !== "--project" || process.argv.length !== 4)) {
    return yield* Effect.die("Usage: plana-sandbox-files [--project <slug>]");
  }
  const project = slug === undefined ? undefined : yield* decodeProjectSlug(slug);
  const mounts = project === undefined ? SANDBOX_FILES_MOUNTS : [projectOutputsMount(project)];
  // Hold exclusive OS-backed locks on every managed mount path before reservation and through
  // finalization so concurrent helpers never race on publication, guard dirs, or VFS caches,
  // and reserve both read-only and read-write paths so outages never expose writable local dirs.
  for (const item of mounts) {
    yield* acquireWritableMountLock(item.path);
    yield* reserveMountPath(item.path);
  }

  const mountClient = yield* Cloudflare.R2.MountBucket();
  const httpClient = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  const hasProcMounts = yield* fs.exists("/proc/mounts").pipe(Effect.orElseSucceed(() => false));
  const mount = (options: Cloudflare.R2.MountAnyBucketOptions) =>
    mountClient.mount(options).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));

  const isFuseMounted = Effect.fn("SandboxFiles.isFuseMounted")(function* (target: string) {
    if (!hasProcMounts) return true;
    const contents = yield* fs.readFileString("/proc/mounts").pipe(Effect.orElseSucceed(() => ""));
    return parseFuseMountedFromProcMounts(contents, target);
  });

  // Atomically swap a symlink over a root-resistant temporary guard target for both read-only and
  // read-write mounts so outages, credential revocations, and renewals never expose local dirs.
  const mountFiles = Effect.fn("SandboxFiles.mount")(function* (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) {
    const path = options.path;
    if (!path) return yield* mount(options);
    const isWritable = options.mode === "read-write";
    const directory = paths.dirname(path);
    yield* fs.makeDirectory(directory, { recursive: true });
    const guardPrefix = writableGuardPrefixFor(paths, path);
    const cacheDir = isWritable ? writableCacheDirFor(paths, path) : undefined;
    yield* ensureNoOrphanRclone(fs, spawner, directory, guardPrefix, path, cacheDir).pipe(
      Effect.mapError(
        (error) =>
          new SandboxFilesRecoveryError({
            path: error.path,
            detail: error.detail,
            fatal: false,
          }),
      ),
    );
    const prepared = isWritable
      ? yield* prepareWritableCacheDir(cacheDir!, path, directory).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, paths),
        )
      : undefined;
    const hadPendingDirty = prepared?.hadPendingDirty ?? false;
    const expectedDirtySizes = prepared?.expectedDirtySizes;
    const replayBackupDir = isWritable
      ? writableReplayBackupDirFor(paths, path, directory)
      : undefined;
    const releaseStatus = yield* Ref.make<MountReleaseStatus>(isWritable ? "dirty" : "clean");

    // Protect the underlying mountpoint so even sandbox root gets EROFS/EPERM if FUSE unmounts
    // unexpectedly. Bind-mounting the parent guard dir (not `target` itself) keeps Alchemy's
    // `/proc/mounts` check on `target` accurate for FUSE readiness. Refuse publication when running
    // as root if neither root-resistant mechanism is available.
    const { target } = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const guardDir = yield* fs.makeTempDirectory({ directory, prefix: guardPrefix });
        const mountTarget = paths.join(guardDir, "mount");
        yield* fs.makeDirectory(mountTarget);
        let guardMode: "bind-ro" | "immutable" | "chmod" | undefined;
        const bound = yield* runSystemCommand(spawner, "mount", ["--bind", guardDir, guardDir]);
        if (bound) {
          const ro = yield* runSystemCommand(spawner, "mount", ["-o", "remount,ro,bind", guardDir]);
          if (ro) {
            guardMode = "bind-ro";
          } else {
            yield* runSystemCommand(spawner, "umount", [guardDir]);
          }
        }
        if (guardMode === undefined) {
          const immutable = yield* runSystemCommand(spawner, "chattr", ["+i", mountTarget]);
          if (immutable) {
            guardMode = "immutable";
          } else if (!isRunningAsRoot()) {
            yield* fs.chmod(mountTarget, 0o555).pipe(Effect.ignore);
            guardMode = "chmod";
          }
        }
        if (guardMode === undefined) {
          yield* fs.remove(guardDir, { recursive: true }).pipe(Effect.ignore);
          return yield* new SandboxFilesRecoveryError({
            path,
            detail:
              "Refusing mount: could not establish root-resistant read-only guard on mount target",
            fatal: true,
          });
        }
        return { guardDir, target: mountTarget, guardMode };
      }),
      ({ guardDir, target: mountTarget, guardMode }) =>
        Effect.gen(function* () {
          if (guardMode === "bind-ro") {
            yield* runSystemCommand(spawner, "umount", [guardDir]);
          } else if (guardMode === "immutable") {
            yield* runSystemCommand(spawner, "chattr", ["-i", mountTarget]);
          } else {
            yield* fs.chmod(mountTarget, 0o700).pipe(Effect.ignore);
          }
          const guardCleanup = yield* cleanupGuardTarget(guardDir, mountTarget, path, directory, {
            writeRecoveryMarker: isWritable,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, paths),
          );
          if (isWritable && guardCleanup.preserved) {
            yield* Ref.set(releaseStatus, "corrupt");
          }
        }),
    );

    const publishScope = yield* Scope.make();
    const healthy = yield* Ref.make(true);
    const unhealthySignal = yield* Deferred.make<void>();
    const markUnhealthy = Effect.gen(function* () {
      yield* Ref.set(healthy, false);
      yield* Scope.close(publishScope, Exit.void);
      yield* Deferred.succeed(unhealthySignal, undefined).pipe(Effect.ignore);
    });

    if (isWritable) {
      yield* Effect.addFinalizer(() =>
        finalizeWritableCacheDir(cacheDir!, path, directory).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, paths),
          Effect.tap((result) => Ref.set(releaseStatus, result.status)),
          Effect.asVoid,
        ),
      );
    }
    // Register single-shot spawn enforcement BEFORE `mount` so its release runs AFTER Alchemy's
    // mount finalizer has stopped its internal restart loop; unexpected rclone exits trigger
    // `markUnhealthy` so Plana re-validates the cache before any replacement rclone starts.
    yield* rcloneSpawnRegistry.register(target, () => markUnhealthy);
    yield* mount(
      cacheDir !== undefined
        ? {
            ...options,
            path: target,
            cacheDir,
            ...(hadPendingDirty ? { cacheMaxSize: "off" } : {}),
          }
        : { ...options, path: target },
    );
    if (isWritable) {
      // Wait for rclone's VFS writeback to finish while the mount is still alive; skip waiting if
      // rclone has already exited unexpectedly so finalizeWritableCacheDir can run immediately.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (!(yield* Ref.get(healthy))) return;
          yield* waitForWritableCacheClean(cacheDir!, path).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, paths),
            Effect.asVoid,
          );
        }),
      );
    }

    yield* Effect.addFinalizer(() => Scope.close(publishScope, Exit.void));

    if (hasProcMounts) {
      yield* Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep("250 millis");
          if (!(yield* isFuseMounted(target))) {
            yield* markUnhealthy;
            return;
          }
        }
      }).pipe(Effect.forkScoped);
    }

    const publish = publishOutputs(path, target).pipe(
      Effect.provideService(Scope.Scope, publishScope),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, paths),
    );

    // If a prior run or renewal left dirty entries in this mount's cache, keep the healthy mount
    // alive until rclone flushes them to R2 (bounded by credential renewal, not a fixed 60s kill
    // cycle), publishing only once writeback is confirmed clean.
    if (hadPendingDirty) {
      yield* runWritableRecoveryWatcher({
        cacheDir: cacheDir!,
        mountPath: path,
        recoveryParentDir: directory,
        ...(expectedDirtySizes !== undefined ? { expectedDirtySizes } : {}),
        ...(replayBackupDir !== undefined ? { replayBackupDir } : {}),
        isHealthy: () => Ref.get(healthy),
        onClean: () =>
          publish.pipe(
            Effect.catch((error) =>
              Effect.logError("Could not publish recovered sandbox outputs", error).pipe(
                Effect.andThen(markUnhealthy),
              ),
            ),
          ),
        onCorrupt: () => Ref.set(releaseStatus, "corrupt").pipe(Effect.andThen(markUnhealthy)),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, paths),
        Effect.forkScoped,
      );
    } else if (yield* Ref.get(healthy)) {
      yield* publish;
    }

    return {
      path,
      releaseStatus: () => Ref.get(releaseStatus),
      isHealthy: () => Ref.get(healthy),
      awaitUnhealthy: Deferred.await(unhealthySignal),
    };
  });

  yield* runSandboxFiles(
    {
      mount: mountFiles,
      fetchCredentials: (m) =>
        fetchSandboxFilesCredentials(config, m).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
      inspectPendingState: (m) =>
        m.mode === "read-write"
          ? inspectWritablePendingState(
              writableCacheDirFor(paths, m.path),
              m.path,
              paths.dirname(m.path),
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, paths),
            )
          : Effect.succeed<MountReleaseStatus>("clean"),
      onUnflushedExit: () => Effect.sync(markUnflushedShutdown),
    },
    project,
  );
}).pipe(Effect.scoped, Effect.provide(MountBucketHost));

NodeRuntime.runMain(program, {
  teardown: (exit, onExit) => onExit(sandboxFilesExitCode(exit, unflushedShutdown)),
});
