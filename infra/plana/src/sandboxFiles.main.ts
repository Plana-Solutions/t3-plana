#!/usr/bin/env node
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectSlug } from "@t3tools/contracts/sandbox";
import {
  SANDBOX_OUTPUTS_PATH,
  publishOutputs,
  reserveOutputs,
} from "@t3tools/shared/sandboxOutputs";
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
  SandboxFilesRecoveryError,
  acquireWritableMountLock,
  fetchSandboxFilesCredentials,
  finalizeWritableCacheDir,
  parseFuseMountedFromProcMounts,
  prepareWritableCacheDir,
  projectOutputsMount,
  runSandboxFiles,
  sandboxFilesConfigFromEnv,
  waitForWritableCacheClean,
  writableCacheDirFor,
} from "./sandboxFiles.ts";

const decodeProjectSlug = Schema.decodeUnknownEffect(ProjectSlug);
const config = sandboxFilesConfigFromEnv(process.env);
const markProcessExitFailure = () => {
  process.exitCode = 1;
};
const runtimeContext: Alchemy.BaseRuntimeContext = {
  Type: "Plana.Sandbox",
  id: "SandboxFiles",
  env: process.env,
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

const MountBucketHost = Cloudflare.R2.MountBucketLive.pipe(
  Layer.provide(Layer.succeed(Self, { Type: "Plana.Sandbox", LogicalId: "SandboxFiles" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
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

const program = Effect.gen(function* () {
  if (!config) {
    return yield* Effect.logInfo("PLANA_PROJECT_FILES_URL/TOKEN not set; no files to mount");
  }
  const [, , flag, slug] = process.argv;
  if (flag !== undefined && (flag !== "--project" || process.argv.length !== 4)) {
    return yield* Effect.die("Usage: plana-sandbox-files [--project <slug>]");
  }
  const project = slug === undefined ? undefined : yield* decodeProjectSlug(slug);
  const writablePath =
    project === undefined ? SANDBOX_OUTPUTS_PATH : projectOutputsMount(project).path;
  // Hold an exclusive OS-backed lock on the writable output path before reservation and through
  // finalization so concurrent helper invocations can never race on publication or VFS caches.
  yield* acquireWritableMountLock(writablePath);
  if (project !== undefined) yield* reserveOutputs(writablePath);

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

  // Atomically swap a symlink for read-write mounts so renewal never exposes a local directory.
  const mountFiles = Effect.fn("SandboxFiles.mount")(function* (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) {
    const path = options.path;
    if (!path || options.mode !== "read-write") return yield* mount(options);
    const directory = paths.dirname(path);
    yield* fs.makeDirectory(directory, { recursive: true });
    const cacheDir = writableCacheDirFor(paths, path);
    const { hadPendingDirty } = yield* prepareWritableCacheDir(cacheDir, path, directory).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, paths),
    );
    const releaseStatus = yield* Ref.make<MountReleaseStatus>("dirty");

    // Protect the underlying mountpoint so even sandbox root gets EROFS/EPERM if FUSE unmounts
    // unexpectedly. Bind-mounting the parent guard dir (not `target` itself) keeps Alchemy's
    // `/proc/mounts` check on `target` accurate for FUSE readiness.
    const { target } = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const guardDir = yield* fs.makeTempDirectory({ directory, prefix: ".guard-" });
        const mountTarget = paths.join(guardDir, "mount");
        yield* fs.makeDirectory(mountTarget);
        let guardMode: "bind-ro" | "immutable" | "chmod" = "chmod";
        const bound = yield* runSystemCommand(spawner, "mount", ["--bind", guardDir, guardDir]);
        if (bound) {
          const ro = yield* runSystemCommand(spawner, "mount", ["-o", "remount,ro,bind", guardDir]);
          if (ro) {
            guardMode = "bind-ro";
          } else {
            yield* runSystemCommand(spawner, "umount", [guardDir]);
          }
        }
        if (guardMode !== "bind-ro") {
          const immutable = yield* runSystemCommand(spawner, "chattr", ["+i", mountTarget]);
          if (immutable) {
            guardMode = "immutable";
          } else {
            yield* fs.chmod(mountTarget, 0o555).pipe(Effect.ignore);
          }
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
          yield* fs.remove(guardDir, { recursive: true }).pipe(Effect.ignore);
        }),
    );

    yield* Effect.addFinalizer(() =>
      finalizeWritableCacheDir(cacheDir, path, directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, paths),
        Effect.tap((result) => Ref.set(releaseStatus, result.status)),
        Effect.asVoid,
      ),
    );
    yield* mount({ ...options, path: target, cacheDir });
    // Wait for rclone's VFS writeback to finish while the mount is still alive; any still-dirty
    // cache after unmount stays in place for resumption (or is quarantined if corrupt).
    yield* Effect.addFinalizer(() =>
      waitForWritableCacheClean(cacheDir, path).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, paths),
        Effect.asVoid,
      ),
    );

    // If a prior run or renewal left dirty entries in this mount's cache, confirm rclone has
    // flushed them to R2 before publishing the public output path.
    if (hadPendingDirty) {
      const recovered = yield* waitForWritableCacheClean(cacheDir, path).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, paths),
      );
      if (!recovered.clean) {
        return yield* new SandboxFilesRecoveryError({
          path,
          detail: `Pending writeback did not finish before publication (${recovered.dirtyFiles.join(", ")})`,
          fatal: recovered.status === "corrupt",
        });
      }
    }

    const publishScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(publishScope, Exit.void));
    yield* publishOutputs(path, target).pipe(
      Effect.provideService(Scope.Scope, publishScope),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, paths),
    );

    const healthy = yield* Ref.make(true);
    const unhealthySignal = yield* Deferred.make<void>();
    if (hasProcMounts) {
      yield* Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep("250 millis");
          if (!(yield* isFuseMounted(target))) {
            yield* Ref.set(healthy, false);
            yield* Scope.close(publishScope, Exit.void);
            yield* Deferred.succeed(unhealthySignal, undefined).pipe(Effect.ignore);
            return;
          }
        }
      }).pipe(Effect.forkScoped);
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
      onUnflushedExit: () => Effect.sync(markProcessExitFailure),
    },
    project,
  );
}).pipe(Effect.scoped, Effect.provide(MountBucketHost));

NodeRuntime.runMain(program);
