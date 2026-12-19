// @effect-diagnostics nodeBuiltinImport:off - Sandbox files daemon runs under Node 22+ in the Daytona sandbox.
import * as NodeSqlite from "node:sqlite";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { type ProjectSlug, SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import {
  SANDBOX_FILES_ROOT,
  SANDBOX_OUTPUTS_PATH,
  reserveOutputs,
} from "@t3tools/shared/sandboxOutputs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export interface SandboxFilesMount {
  readonly path: string;
  readonly mode: Cloudflare.R2.BucketMountMode;
  readonly credentialsPath: string;
}

export const SANDBOX_FILES_MOUNTS: ReadonlyArray<SandboxFilesMount> = [
  {
    path: `${SANDBOX_FILES_ROOT}/files`,
    mode: "read-only",
    credentialsPath: "/v1/project-files/files/r2-credentials",
  },
  {
    path: SANDBOX_OUTPUTS_PATH,
    mode: "read-write",
    credentialsPath: "/v1/project-files/outputs/r2-credentials",
  },
  {
    path: `${SANDBOX_FILES_ROOT}/projects`,
    mode: "read-only",
    credentialsPath: "/v1/project-files/r2-credentials",
  },
];

export const projectOutputsMount = (slug: ProjectSlug): SandboxFilesMount => ({
  path: `${SANDBOX_FILES_ROOT}/project-outputs/${slug}`,
  mode: "read-write",
  credentialsPath: `/v1/project-files/${slug}/outputs/r2-credentials`,
});

const RENEW_MARGIN = Duration.minutes(10);
// Checked against wall clock so paused-sandbox timer freezes still trigger renewal.
const TICK = Duration.seconds(30);
const WRITABLE_CACHE_FLUSH_POLL = Duration.millis(500);
const WRITABLE_CACHE_FLUSH_TIMEOUT = Duration.seconds(60);
const WRITABLE_CACHE_CLEAN_POLLS = 2;

const RFC3339_TIMESTAMP =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const isValidRfc3339Timestamp = (value: string): boolean => {
  if (!RFC3339_TIMESTAMP.test(value)) return false;
  const year = Number.parseInt(value.slice(0, 4), 10);
  const month = Number.parseInt(value.slice(5, 7), 10);
  const day = Number.parseInt(value.slice(8, 10), 10);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= maxDay;
};

const decodeVfsMeta = Schema.decodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      Dirty: Schema.Boolean,
      ModTime: Schema.optional(Schema.NullOr(Schema.String)),
      ATime: Schema.optional(Schema.NullOr(Schema.String)),
      Fingerprint: Schema.optional(Schema.NullOr(Schema.String)),
      Size: Schema.optional(Schema.Number),
      Rs: Schema.optional(
        Schema.NullOr(
          Schema.Array(
            Schema.Struct({
              Pos: Schema.Number,
              Size: Schema.Number,
            }),
          ),
        ),
      ),
    }),
  ),
);

const decodeRecoveryMarker = Schema.decodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      mount: Schema.String,
    }),
  ),
);

const encodeRecoveryMarker = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mount: Schema.String,
      recovery: Schema.String,
      dirtyFiles: Schema.Array(Schema.String),
      recordedAtMs: Schema.Number,
    }),
  ),
);

export type WritableCacheState =
  | { readonly status: "clean"; readonly clean: true }
  | { readonly status: "dirty"; readonly clean: false; readonly dirtyFiles: ReadonlyArray<string> }
  | {
      readonly status: "corrupt";
      readonly clean: false;
      readonly dirtyFiles: ReadonlyArray<string>;
    };

export type WritableRecoveryKind = "cache" | "guard";

const SANDBOX_MOUNT_UNAVAILABLE = "/dev/null/plana-outputs-unavailable";

export const writableMountLockPath = (paths: Path.Path, mountPath: string): string =>
  paths.join(paths.dirname(mountPath), `.lock-${paths.basename(mountPath)}.sqlite`);

export const writableCacheDirFor = (paths: Path.Path, mountPath: string): string =>
  paths.join(paths.dirname(mountPath), `.cache-${paths.basename(mountPath)}`);

export const writableRecoveryMarkerFor = (
  paths: Path.Path,
  mountPath: string,
  kind: WritableRecoveryKind = "cache",
  directory: string = paths.dirname(mountPath),
): string => paths.join(directory, `.recovery-required-${paths.basename(mountPath)}.${kind}.json`);

const legacyRecoveryMarkerFor = (
  paths: Path.Path,
  mountPath: string,
  directory: string = paths.dirname(mountPath),
): string => paths.join(directory, `.recovery-required-${paths.basename(mountPath)}.json`);

const previousKindRecoveryMarkerFor = (
  paths: Path.Path,
  mountPath: string,
  kind: WritableRecoveryKind,
  directory: string = paths.dirname(mountPath),
): string => paths.join(directory, `.recovery-required-${kind}-${paths.basename(mountPath)}.json`);

export const writableRecoveryMarkersFor = (
  paths: Path.Path,
  mountPath: string,
  directory: string = paths.dirname(mountPath),
): ReadonlyArray<string> => [
  writableRecoveryMarkerFor(paths, mountPath, "cache", directory),
  writableRecoveryMarkerFor(paths, mountPath, "guard", directory),
  legacyRecoveryMarkerFor(paths, mountPath, directory),
  previousKindRecoveryMarkerFor(paths, mountPath, "cache", directory),
  previousKindRecoveryMarkerFor(paths, mountPath, "guard", directory),
];

export const writableGuardPrefixFor = (paths: Path.Path, mountPath: string): string =>
  `.guard-${paths.basename(mountPath)}.`;

const replaceMountLink = Effect.fn("SandboxFiles.replaceMountLink")(function* (
  path: string,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({
    directory: paths.dirname(path),
    prefix: ".publish-",
  });
  const link = paths.join(dir, "link");
  yield* fs.symlink(target, link);
  yield* fs.rename(link, path);
}, Effect.scoped);

export const reserveMountPath = Effect.fn("SandboxFiles.reserveMountPath")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* reserveOutputs(path);
  // `reserveOutputs` returns early on existing symlinks for paths other than `/mnt/plana/outputs`.
  // Once the exclusive mount lock is held, reset any stale symlink left by a crashed helper back
  // to the non-directory sentinel so local writes fail until a fresh FUSE mount is published.
  const current = yield* fs.readLink(path).pipe(Effect.orElseSucceed(() => undefined));
  if (current !== SANDBOX_MOUNT_UNAVAILABLE) {
    yield* replaceMountLink(path, SANDBOX_MOUNT_UNAVAILABLE);
  }
});

// On Linux, bind every rclone child's lifetime to the helper via PR_SET_PDEATHSIG before
// exec'ing rclone in-place so an abrupt SIGKILL cannot leave an orphaned rclone writing to
// the same deterministic cache directory.
export const RCLONE_PDEATHSIG_PYTHON = [
  "import ctypes, os, signal, sys",
  "expected = int(sys.argv[1])",
  'ctypes.CDLL("libc.so.6").prctl(1, signal.SIGTERM)',
  "if os.getppid() != expected:",
  "    sys.exit(143)",
  'os.execvp("rclone", ["rclone", *sys.argv[2:]])',
].join("\n");

export const sandboxFilesExitCode = (
  exit: Exit.Exit<unknown, unknown>,
  unflushedShutdown: boolean,
): number => {
  if (unflushedShutdown) return 1;
  if (Exit.isSuccess(exit)) return 0;
  if (Cause.hasInterruptsOnly(exit.cause)) return 0;
  return 1;
};

const isGuardMountTarget = (candidate: string, directory: string, guardPrefix: string): boolean => {
  const normalizedDir = directory.length > 1 ? directory.replace(/\/+$/, "") : directory;
  const targetPrefix = `${normalizedDir}/${guardPrefix}`;
  if (!candidate.startsWith(targetPrefix)) return false;
  const rest = candidate.slice(targetPrefix.length);
  if (!rest.endsWith("/mount")) return false;
  const suffix = rest.slice(0, -"/mount".length);
  return suffix.length > 0 && !suffix.includes("/");
};

export const findOrphanRclonePids = (
  entries: ReadonlyArray<{ readonly pid: number; readonly cmdline: string }>,
  options: {
    readonly directory: string;
    readonly guardPrefix: string;
    readonly cacheDir?: string;
  },
): ReadonlyArray<number> => {
  const pids: Array<number> = [];
  for (const entry of entries) {
    const argv = entry.cmdline.split("\0").filter((arg) => arg.length > 0);
    if (argv.length < 4) continue;
    const bin = argv[0]!;
    const isRclone = bin === "rclone" || bin.endsWith("/rclone");
    if (!isRclone || argv[1] !== "mount") continue;
    if (!isGuardMountTarget(argv[3]!, options.directory, options.guardPrefix)) continue;
    if (options.cacheDir !== undefined) {
      let hasCacheDir = false;
      for (let i = 4; i < argv.length; i += 1) {
        if (argv[i] === `--cache-dir=${options.cacheDir}`) {
          hasCacheDir = true;
          break;
        }
        if (argv[i] === "--cache-dir" && argv[i + 1] === options.cacheDir) {
          hasCacheDir = true;
          break;
        }
      }
      if (!hasCacheDir) continue;
    }
    pids.push(entry.pid);
  }
  return pids;
};

export const findGuardFuseMounts = (
  procMounts: string,
  directory: string,
  guardPrefix: string,
): ReadonlyArray<string> => {
  const mounts: Array<string> = [];
  for (const line of procMounts.split("\n")) {
    if (line.length === 0) continue;
    const parts = line.split(" ");
    if (parts.length < 3 || !parts[2]!.startsWith("fuse")) continue;
    const candidate = parts[1]!
      .replaceAll("\\040", " ")
      .replaceAll("\\011", "\t")
      .replaceAll("\\012", "\n")
      .replaceAll("\\134", "\\");
    if (isGuardMountTarget(candidate, directory, guardPrefix)) {
      mounts.push(candidate);
    }
  }
  return mounts;
};

const openExclusiveLockDb = (lockPath: string): NodeSqlite.DatabaseSync => {
  const db = new NodeSqlite.DatabaseSync(lockPath);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

const closeExclusiveLockDb = (db: NodeSqlite.DatabaseSync): void => {
  try {
    db.exec("ROLLBACK");
  } catch {
    // Closing the connection releases the OS lock regardless.
  } finally {
    db.close();
  }
};

// OS-backed POSIX advisory lock via SQLite EXCLUSIVE transaction: serializes concurrent helpers
// targeting the same output path across processes and releases automatically if the holder crashes.
export const acquireWritableMountLock = Effect.fn("SandboxFiles.acquireWritableMountLock")(
  function* (mountPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const directory = paths.dirname(mountPath);
    yield* fs.makeDirectory(directory, { recursive: true });
    const lockPath = writableMountLockPath(paths, mountPath);
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => openExclusiveLockDb(lockPath),
        catch: (cause) =>
          new SandboxFilesMountLockError({
            path: mountPath,
            detail:
              cause instanceof Error
                ? `mount lock busy or unavailable (${lockPath}): ${cause.message}`
                : `mount lock busy or unavailable (${lockPath})`,
          }),
      }),
      (db) => Effect.sync(() => closeExclusiveLockDb(db)),
    );
    return lockPath;
  },
);

const collectRelativeFiles = Effect.fn("SandboxFiles.collectRelativeFiles")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const rootExists = yield* fs.exists(root);
  if (!rootExists) return [] as Array<{ readonly rel: string; readonly size: number | undefined }>;
  const files: Array<{ readonly rel: string; readonly size: number | undefined }> = [];
  const stack: Array<string> = [""];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir === "" ? root : paths.join(root, relDir);
    const entries = yield* fs.readDirectory(absDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as Array<string>),
      ),
    );
    for (const entry of entries) {
      const rel = relDir === "" ? entry : `${relDir}/${entry}`;
      const abs = paths.join(absDir, entry);
      const info = yield* fs.lstat(abs).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (!info) continue;
      if (info.type === "Directory") {
        stack.push(rel);
      } else {
        files.push({
          rel,
          size: info.type === "File" ? Number(info.size) : undefined,
        });
      }
    }
  }
  return files;
});

const isValidDirtyDataFile = (
  meta: {
    readonly Size?: number | undefined;
    readonly Rs?: ReadonlyArray<{ readonly Pos: number; readonly Size: number }> | null | undefined;
  },
  actualSize: number | undefined,
): boolean => {
  if (actualSize === undefined || !Number.isSafeInteger(actualSize) || actualSize < 0) {
    return false;
  }
  if (meta.Size === undefined || !Number.isSafeInteger(meta.Size) || meta.Size < 0) {
    return false;
  }
  // rclone's reload replaces recorded `Size` with the backing file's actual `st_size`; valid
  // sparse files retain their full logical length, so any size mismatch risks truncating R2.
  if (actualSize !== meta.Size) {
    return false;
  }
  if (meta.Rs === undefined) {
    return false;
  }
  if (meta.Rs === null || meta.Rs.length === 0) {
    return true;
  }
  for (const range of meta.Rs) {
    if (
      !Number.isSafeInteger(range.Pos) ||
      !Number.isSafeInteger(range.Size) ||
      range.Pos < 0 ||
      range.Size < 0
    ) {
      return false;
    }
    const end = range.Pos + range.Size;
    if (!Number.isSafeInteger(end) || end > meta.Size) {
      return false;
    }
  }
  return true;
};

// rclone's VFS full cache writes data under `<cacheDir>/vfs/...` and JSON metadata with
// `Dirty: true` under `<cacheDir>/vfsMeta/...` until upload completes (`Dirty: false`).
// Distinguish recoverable valid `Dirty: true` entries from corrupt/orphan/truncated cache files.
export const inspectWritableCacheDir = Effect.fn("SandboxFiles.inspectWritableCacheDir")(function* (
  cacheDir: string,
): Effect.fn.Return<WritableCacheState, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  return yield* Effect.gen(function* () {
    const metaRoot = paths.join(cacheDir, "vfsMeta");
    const dataRoot = paths.join(cacheDir, "vfs");
    const metaFiles = yield* collectRelativeFiles(metaRoot);
    const dataFiles = yield* collectRelativeFiles(dataRoot);
    const validDirty = new Map<
      string,
      {
        readonly Size?: number | undefined;
        readonly Rs?:
          | ReadonlyArray<{ readonly Pos: number; readonly Size: number }>
          | null
          | undefined;
      }
    >();
    const validMeta = new Set<string>();
    const corrupt = new Set<string>();
    for (const { rel } of metaFiles) {
      const raw = yield* fs
        .readFileString(paths.join(metaRoot, rel))
        .pipe(Effect.catch(() => Effect.undefined));
      if (raw === undefined) {
        corrupt.add(rel);
        continue;
      }
      const parsed = decodeVfsMeta(raw);
      if (
        Exit.isFailure(parsed) ||
        (typeof parsed.value.ModTime === "string" &&
          !isValidRfc3339Timestamp(parsed.value.ModTime)) ||
        (typeof parsed.value.ATime === "string" && !isValidRfc3339Timestamp(parsed.value.ATime))
      ) {
        corrupt.add(rel);
      } else {
        validMeta.add(rel);
        if (parsed.value.Dirty) {
          validDirty.set(rel, parsed.value);
        }
      }
    }
    const dataFileSizes = new Map(dataFiles.map((entry) => [entry.rel, entry.size]));
    for (const { rel } of dataFiles) {
      if (!validMeta.has(rel)) {
        corrupt.add(rel);
      }
    }
    for (const [rel, meta] of validDirty) {
      if (!dataFileSizes.has(rel) || !isValidDirtyDataFile(meta, dataFileSizes.get(rel))) {
        corrupt.add(rel);
      }
    }
    if (corrupt.size > 0) {
      return {
        status: "corrupt",
        clean: false,
        dirtyFiles: [...new Set([...corrupt, ...validDirty.keys()])].toSorted(),
      } satisfies WritableCacheState;
    }
    if (validDirty.size > 0) {
      return {
        status: "dirty",
        clean: false,
        dirtyFiles: [...validDirty.keys()].toSorted(),
      } satisfies WritableCacheState;
    }
    return { status: "clean", clean: true } satisfies WritableCacheState;
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed({
        status: "corrupt",
        clean: false,
        dirtyFiles: ["<unreadable-cache>"],
      } satisfies WritableCacheState),
    ),
  );
});

export const waitForWritableCacheClean = Effect.fn("SandboxFiles.waitForWritableCacheClean")(
  function* (
    cacheDir: string,
    mountPath: string,
    options?: {
      readonly pollInterval?: Duration.Input;
      readonly timeout?: Duration.Input;
      readonly requiredCleanPolls?: number;
      readonly onPoll?: (state: WritableCacheState) => Effect.Effect<void>;
    },
  ) {
    const pollInterval = Duration.fromInputUnsafe(
      options?.pollInterval ?? WRITABLE_CACHE_FLUSH_POLL,
    );
    const timeout = Duration.fromInputUnsafe(options?.timeout ?? WRITABLE_CACHE_FLUSH_TIMEOUT);
    const requiredCleanPolls = options?.requiredCleanPolls ?? WRITABLE_CACHE_CLEAN_POLLS;
    const pollMs = Math.max(1, Duration.toMillis(pollInterval));
    const deadline = (yield* Clock.currentTimeMillis) + Math.max(0, Duration.toMillis(timeout));
    let consecutiveClean = 0;

    for (;;) {
      const state = yield* inspectWritableCacheDir(cacheDir);
      if (options?.onPoll) {
        yield* options.onPoll(state);
      }
      if (state.clean) {
        consecutiveClean += 1;
        if (consecutiveClean >= requiredCleanPolls) {
          return state;
        }
      } else {
        consecutiveClean = 0;
      }
      const now = yield* Clock.currentTimeMillis;
      if (now >= deadline) {
        if (!state.clean) {
          yield* Effect.logWarning("Timed out waiting for sandbox output writeback to finish", {
            mount: mountPath,
            cacheDir,
            status: state.status,
            dirtyFiles: state.dirtyFiles,
          });
        }
        return state;
      }
      yield* Effect.sleep(Duration.millis(Math.min(pollMs, deadline - now)));
    }
  },
);

const writeRecoveryMarkerAtomically = Effect.fn("SandboxFiles.writeRecoveryMarker")(function* (
  mountPath: string,
  recoveryParentDir: string,
  kind: WritableRecoveryKind,
  recovery: string,
  dirtyFiles: ReadonlyArray<string>,
  now: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const marker = writableRecoveryMarkerFor(paths, mountPath, kind, recoveryParentDir);
  const payload = yield* encodeRecoveryMarker({
    mount: mountPath,
    recovery,
    dirtyFiles,
    recordedAtMs: now,
  });
  const tmpMarker = `${marker}.tmp-${now}`;
  yield* fs.writeFileString(tmpMarker, payload);
  yield* fs
    .rename(tmpMarker, marker)
    .pipe(Effect.onError(() => fs.remove(tmpMarker).pipe(Effect.ignore)));
  return marker;
});

const quarantineCorruptCacheDir = Effect.fn("SandboxFiles.quarantineCorruptCacheDir")(function* (
  cacheDir: string,
  mountPath: string,
  recoveryParentDir: string,
  dirtyFiles: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const recovery = paths.join(
    recoveryParentDir,
    `.dirty-cache-recovery-${now}-${paths.basename(cacheDir)}`,
  );
  // Persist the recovery marker BEFORE moving the cache so ENOSPC or a crash can never leave
  // an absent cache directory without a recovery barrier. If writing the marker fails, leave
  // the original cache directory untouched so the next startup still detects the corruption.
  const markerResult = yield* writeRecoveryMarkerAtomically(
    mountPath,
    recoveryParentDir,
    "cache",
    recovery,
    dirtyFiles,
    now,
  ).pipe(Effect.result);
  if (markerResult._tag === "Failure") {
    yield* Effect.logError(
      "Failed to persist recovery marker; leaving corrupt sandbox output cache intact in place",
      {
        mount: mountPath,
        cacheDir,
        dirtyFiles,
      },
    );
    return {
      preservedPath: cacheDir,
      marker: writableRecoveryMarkerFor(paths, mountPath, "cache", recoveryParentDir),
      markerWritten: false as const,
    };
  }
  const marker = markerResult.success;
  const preservedPath = yield* fs.rename(cacheDir, recovery).pipe(
    Effect.as(recovery),
    Effect.orElseSucceed(() => cacheDir),
  );
  if (preservedPath !== recovery) {
    yield* writeRecoveryMarkerAtomically(
      mountPath,
      recoveryParentDir,
      "cache",
      preservedPath,
      dirtyFiles,
      now,
    ).pipe(Effect.ignore);
  }
  yield* Effect.logError("Quarantined unreadable or unconfirmed sandbox output cache", {
    mount: mountPath,
    recovery: preservedPath,
    marker,
    dirtyFiles,
  });
  return { preservedPath, marker, markerWritten: true as const };
});

export const cleanupGuardTarget = Effect.fn("SandboxFiles.cleanupGuardTarget")(function* (
  guardDir: string,
  mountTarget: string,
  mountPath: string,
  recoveryParentDir: string,
  options?: { readonly writeRecoveryMarker?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const entries = yield* fs.readDirectory(mountTarget).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as Array<string>),
    ),
    Effect.orElseSucceed(() => ["<unreadable-guard-target>"] as Array<string>),
  );
  if (entries.length === 0) {
    yield* fs.remove(guardDir, { recursive: true }).pipe(Effect.ignore);
    return { preserved: false as const };
  }
  // Never recursively delete unexpected files found inside an unmounted guard target.
  const now = yield* Clock.currentTimeMillis;
  const recovery = paths.join(
    recoveryParentDir,
    `.local-recovery-${now}-${paths.basename(mountPath)}`,
  );
  const writeMarker = options?.writeRecoveryMarker ?? true;
  const canRename = writeMarker
    ? (yield* writeRecoveryMarkerAtomically(
        mountPath,
        recoveryParentDir,
        "guard",
        recovery,
        entries,
        now,
      ).pipe(Effect.result))._tag === "Success"
    : true;
  const preservedPath = canRename
    ? yield* fs.rename(mountTarget, recovery).pipe(
        Effect.as(recovery),
        Effect.orElseSucceed(() => mountTarget),
      )
    : mountTarget;
  if (writeMarker && canRename && preservedPath !== recovery) {
    yield* writeRecoveryMarkerAtomically(
      mountPath,
      recoveryParentDir,
      "guard",
      preservedPath,
      entries,
      now,
    ).pipe(Effect.ignore);
  }
  if (preservedPath === recovery) {
    yield* fs.remove(guardDir, { recursive: true }).pipe(Effect.ignore);
  }
  yield* Effect.logError(
    "Preserved unexpected local files found in unmounted sandbox guard directory",
    {
      mount: mountPath,
      recovery: preservedPath,
      entries,
    },
  );
  return { preserved: true as const, recovery: preservedPath, entries };
});

// Keep a healthy recovering mount alive across polling deadlines until rclone finishes flushing
// pre-existing dirty entries, then publish. Only abort early if the cache turns corrupt or the
// mount loses health (e.g. unexpected unmount or scope close at credential renewal).
export const runWritableRecoveryWatcher = Effect.fn("SandboxFiles.runWritableRecoveryWatcher")(
  function* (input: {
    readonly cacheDir: string;
    readonly mountPath: string;
    readonly pollInterval?: Duration.Input;
    readonly requiredCleanPolls?: number;
    readonly isHealthy: () => Effect.Effect<boolean>;
    readonly onClean: () => Effect.Effect<void>;
    readonly onCorrupt: (dirtyFiles: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly onPoll?: (state: WritableCacheState) => Effect.Effect<void>;
  }) {
    const pollInterval = Duration.fromInputUnsafe(input.pollInterval ?? WRITABLE_CACHE_FLUSH_POLL);
    const requiredCleanPolls = input.requiredCleanPolls ?? WRITABLE_CACHE_CLEAN_POLLS;
    let consecutiveClean = 0;
    for (;;) {
      if (!(yield* input.isHealthy())) {
        return { outcome: "unhealthy" as const };
      }
      const state = yield* inspectWritableCacheDir(input.cacheDir);
      if (input.onPoll) {
        yield* input.onPoll(state);
      }
      if (state.status === "corrupt") {
        yield* input.onCorrupt(state.dirtyFiles);
        return { outcome: "corrupt" as const, dirtyFiles: state.dirtyFiles };
      }
      if (state.clean) {
        consecutiveClean += 1;
        if (consecutiveClean >= requiredCleanPolls) {
          if (!(yield* input.isHealthy())) {
            return { outcome: "unhealthy" as const };
          }
          yield* input.onClean();
          return { outcome: "published" as const };
        }
      } else {
        consecutiveClean = 0;
      }
      yield* Effect.sleep(pollInterval);
    }
  },
);

const findResidualGuardFiles = Effect.fn("SandboxFiles.findResidualGuardFiles")(function* (
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const guardPrefix = writableGuardPrefixFor(paths, mountPath);
  const parentEntries = yield* fs.readDirectory(recoveryParentDir).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as Array<string>),
    ),
  );
  for (const entry of parentEntries) {
    if (!entry.startsWith(guardPrefix)) continue;
    const guardDir = paths.join(recoveryParentDir, entry);
    const guardMount = paths.join(guardDir, "mount");
    const residual = yield* fs.readDirectory(guardMount).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as Array<string>),
      ),
      Effect.orElseSucceed(() => ["<unreadable-guard-target>"] as Array<string>),
    );
    if (residual.length > 0) {
      return { guardMount, residual } as const;
    }
  }
  return undefined;
});

const findBlockingRecoveryMarker = Effect.fn("SandboxFiles.findBlockingRecoveryMarker")(function* (
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const currentMarkers = [
    writableRecoveryMarkerFor(paths, mountPath, "cache", recoveryParentDir),
    writableRecoveryMarkerFor(paths, mountPath, "guard", recoveryParentDir),
  ];
  for (const marker of currentMarkers) {
    if (yield* fs.exists(marker)) {
      return marker;
    }
  }
  const legacyMarkers = [
    legacyRecoveryMarkerFor(paths, mountPath, recoveryParentDir),
    previousKindRecoveryMarkerFor(paths, mountPath, "cache", recoveryParentDir),
    previousKindRecoveryMarkerFor(paths, mountPath, "guard", recoveryParentDir),
  ];
  for (const marker of legacyMarkers) {
    if (!(yield* fs.exists(marker))) continue;
    const raw = yield* fs.readFileString(marker).pipe(Effect.catch(() => Effect.undefined));
    if (raw === undefined) {
      return marker;
    }
    const parsed = decodeRecoveryMarker(raw);
    if (Exit.isFailure(parsed) || parsed.value.mount === mountPath) {
      return marker;
    }
  }
  return undefined;
});

export const inspectWritablePendingState = Effect.fn("SandboxFiles.inspectWritablePendingState")(
  function* (
    cacheDir: string,
    mountPath: string,
    recoveryParentDir: string,
  ): Effect.fn.Return<MountReleaseStatus, never, FileSystem.FileSystem | Path.Path> {
    return yield* Effect.gen(function* () {
      if ((yield* findBlockingRecoveryMarker(mountPath, recoveryParentDir)) !== undefined) {
        return "corrupt" as const;
      }
      if ((yield* findResidualGuardFiles(mountPath, recoveryParentDir)) !== undefined) {
        return "corrupt" as const;
      }
      const state = yield* inspectWritableCacheDir(cacheDir);
      return state.status;
    }).pipe(Effect.catchCause(() => Effect.succeed<MountReleaseStatus>("corrupt")));
  },
);

export const prepareWritableCacheDir = Effect.fn("SandboxFiles.prepareWritableCacheDir")(function* (
  cacheDir: string,
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const marker = yield* findBlockingRecoveryMarker(mountPath, recoveryParentDir);
  if (marker !== undefined) {
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Unreconciled recovery marker exists at ${marker}; reconcile preserved files before remounting`,
      fatal: true,
    });
  }
  // Check for residual mount-specific guard directories left behind if a prior cleanup could
  // not write a recovery marker (e.g. ENOSPC) or crashed with unexpected local files inside.
  const residualGuard = yield* findResidualGuardFiles(mountPath, recoveryParentDir);
  if (residualGuard !== undefined) {
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Unreconciled local files remain in residual guard target ${residualGuard.guardMount} (${residualGuard.residual.join(", ")})`,
      fatal: true,
    });
  }
  const state = yield* inspectWritableCacheDir(cacheDir);
  if (state.status === "corrupt") {
    const { preservedPath } = yield* quarantineCorruptCacheDir(
      cacheDir,
      mountPath,
      recoveryParentDir,
      state.dirtyFiles,
    );
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Quarantined unconfirmed cache at ${preservedPath}; reconcile before remounting`,
      fatal: true,
    });
  }
  yield* fs.makeDirectory(cacheDir, { recursive: true });
  return { hadPendingDirty: state.status === "dirty" } as const;
});

export type FinalizeWritableCacheResult =
  | { readonly status: "clean"; readonly preserved: false }
  | {
      readonly status: "dirty";
      readonly preserved: true;
      readonly recovery: string;
      readonly dirtyFiles: ReadonlyArray<string>;
    }
  | {
      readonly status: "corrupt";
      readonly preserved: true;
      readonly recovery: string;
      readonly marker: string;
      readonly dirtyFiles: ReadonlyArray<string>;
    };

export const finalizeWritableCacheDir = Effect.fn("SandboxFiles.finalizeWritableCacheDir")(
  function* (
    cacheDir: string,
    mountPath: string,
    recoveryParentDir: string,
  ): Effect.fn.Return<FinalizeWritableCacheResult, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const state = yield* inspectWritableCacheDir(cacheDir);
    if (state.status === "clean") {
      yield* fs.remove(cacheDir, { recursive: true }).pipe(Effect.ignore);
      return { status: "clean", preserved: false };
    }
    if (state.status === "dirty") {
      // Keep the deterministic cache directory in place so the next rclone instance (on renewal
      // or restart) resumes uploading valid Dirty: true items directly and never serves stale reads.
      yield* Effect.logWarning(
        "Preserved dirty rclone VFS cache in place for automatic writeback resumption",
        { mount: mountPath, cacheDir, dirtyFiles: state.dirtyFiles },
      );
      return {
        status: "dirty",
        preserved: true,
        recovery: cacheDir,
        dirtyFiles: state.dirtyFiles,
      };
    }
    const { preservedPath, marker } = yield* quarantineCorruptCacheDir(
      cacheDir,
      mountPath,
      recoveryParentDir,
      state.dirtyFiles,
    );
    return {
      status: "corrupt",
      preserved: true,
      recovery: preservedPath,
      marker,
      dirtyFiles: state.dirtyFiles,
    };
  },
);

export const parseFuseMountedFromProcMounts = (contents: string, mountPath: string): boolean => {
  const normalized = mountPath.length > 1 ? mountPath.replace(/\/+$/, "") : mountPath;
  for (const line of contents.split("\n")) {
    if (line.length === 0) continue;
    const parts = line.split(" ");
    if (parts.length < 3) continue;
    const candidate = parts[1]!
      .replaceAll("\\040", " ")
      .replaceAll("\\011", "\t")
      .replaceAll("\\012", "\n")
      .replaceAll("\\134", "\\");
    const normalizedCandidate = candidate.length > 1 ? candidate.replace(/\/+$/, "") : candidate;
    if (normalizedCandidate === normalized && parts[2]!.startsWith("fuse")) {
      return true;
    }
  }
  return false;
};

export class SandboxFilesCredentialsError extends Schema.TaggedError<SandboxFilesCredentialsError>()(
  "SandboxFilesCredentialsError",
  { detail: Schema.String, denied: Schema.Boolean },
) {}

export class SandboxFilesMountLockError extends Schema.TaggedError<SandboxFilesMountLockError>()(
  "SandboxFilesMountLockError",
  { path: Schema.String, detail: Schema.String },
) {}

export class SandboxFilesRecoveryError extends Schema.TaggedError<SandboxFilesRecoveryError>()(
  "SandboxFilesRecoveryError",
  { path: Schema.String, detail: Schema.String, fatal: Schema.Boolean },
) {}

export interface SandboxFilesConfig {
  readonly url: string;
  readonly token: string;
}

export function sandboxFilesConfigFromEnv(env: NodeJS.ProcessEnv): SandboxFilesConfig | undefined {
  const url = env.PLANA_PROJECT_FILES_URL?.trim().replace(/\/+$/, "");
  const token = env.PLANA_PROJECT_FILES_TOKEN?.trim();
  return url && token ? { url, token } : undefined;
}

export const toMountOptions = (
  mount: SandboxFilesMount,
  credentials: SandboxBackupCredentials,
): Cloudflare.R2.MountAnyBucketOptions => ({
  path: mount.path,
  mode: mount.mode,
  prefix: credentials.Prefix,
  credentials: {
    endpoint: credentials.Endpoint,
    bucketName: credentials.Bucket,
    region: "auto",
    accessKeyId: credentials.AccessKeyId,
    secretAccessKey: Redacted.make(credentials.SecretAccessKey),
    sessionToken: Redacted.make(credentials.Token),
  },
});

export const renewAtMs = (credentials: SandboxBackupCredentials) =>
  Date.parse(credentials.Expiration) - Duration.toMillis(RENEW_MARGIN);

const decodeCredentials = Schema.decodeUnknownEffect(SandboxBackupCredentials);

export const fetchSandboxFilesCredentials = Effect.fn("SandboxFiles.fetchCredentials")(function* (
  config: SandboxFilesConfig,
  mount: SandboxFilesMount,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const fail = (detail: string, denied = false) =>
    new SandboxFilesCredentialsError({ detail: `${mount.credentialsPath}: ${detail}`, denied });
  return yield* Effect.gen(function* () {
    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(`${config.url}${mount.credentialsPath}`).pipe(
          HttpClientRequest.bearerToken(config.token),
        ),
      )
      .pipe(Effect.mapError(() => fail("credentials request failed")));
    if (response.status === 401 || response.status === 403) {
      return yield* fail(`HTTP ${response.status}`, true);
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(`HTTP ${response.status}`);
    }
    const body = yield* response.json.pipe(
      Effect.mapError(() => fail("invalid credentials response")),
    );
    return yield* decodeCredentials(body).pipe(Effect.mapError(() => fail("malformed response")));
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.catchTags({ TimeoutError: () => Effect.fail(fail("credentials request timed out")) }),
  );
});

export type MountReleaseStatus = "clean" | "dirty" | "corrupt";

export interface SandboxFilesMountHandle {
  readonly path: string;
  readonly releaseStatus?: () => Effect.Effect<MountReleaseStatus>;
  readonly isHealthy?: () => Effect.Effect<boolean>;
  readonly awaitUnhealthy?: Effect.Effect<void>;
}

export interface SandboxFilesDeps {
  readonly mount: (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) => Effect.Effect<
    string | SandboxFilesMountHandle,
    Cloudflare.R2.MountError | SandboxFilesRecoveryError | PlatformError,
    Scope.Scope
  >;
  readonly fetchCredentials: (
    mount: SandboxFilesMount,
  ) => Effect.Effect<SandboxBackupCredentials, SandboxFilesCredentialsError>;
  readonly inspectPendingState?: (mount: SandboxFilesMount) => Effect.Effect<MountReleaseStatus>;
  readonly onUnflushedExit?: (
    mount: SandboxFilesMount,
    status: Exclude<MountReleaseStatus, "clean">,
  ) => Effect.Effect<void>;
}

export const superviseSandboxFilesMount = Effect.fn("SandboxFiles.superviseMount")(function* (
  deps: SandboxFilesDeps,
  mount: SandboxFilesMount,
) {
  let held:
    | {
        readonly scope: Scope.Closeable;
        readonly renewAt: number;
        readonly expiresAt: number;
        readonly releaseStatus?: () => Effect.Effect<MountReleaseStatus>;
        readonly isHealthy?: () => Effect.Effect<boolean>;
        readonly awaitUnhealthy?: Effect.Effect<void>;
      }
    | undefined;
  let pendingUnflushed: Exclude<MountReleaseStatus, "clean"> | undefined;
  const release = Effect.suspend(() => {
    const current = held;
    held = undefined;
    if (!current) return Effect.succeed<MountReleaseStatus>(pendingUnflushed ?? "clean");
    return Scope.close(current.scope, Exit.void).pipe(
      Effect.andThen(
        current.releaseStatus
          ? current.releaseStatus()
          : Effect.succeed<MountReleaseStatus>("clean"),
      ),
      Effect.tap((status) =>
        Effect.sync(() => {
          pendingUnflushed = status === "clean" ? undefined : status;
        }),
      ),
    );
  }).pipe(Effect.uninterruptible);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const released = yield* release;
      const status =
        released === "clean" && deps.inspectPendingState
          ? yield* deps.inspectPendingState(mount)
          : released;
      if (status !== "clean" && deps.onUnflushedExit) {
        yield* deps.onUnflushedExit(mount, status);
      }
    }),
  );

  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    const unhealthy = held?.isHealthy ? !(yield* held.isHealthy()) : false;
    if (unhealthy) {
      yield* Effect.logWarning(
        "Sandbox mount became unmounted unexpectedly; releasing to remount",
        {
          mount: mount.path,
        },
      );
      const status = yield* release;
      if (status === "corrupt") {
        return yield* new SandboxFilesRecoveryError({
          path: mount.path,
          detail: "Writable mount ended with corrupt or unconfirmed cache state",
          fatal: true,
        });
      }
    }
    if (!held || now >= held.renewAt) {
      const fetched = yield* deps.fetchCredentials(mount).pipe(Effect.result);
      if (fetched._tag === "Failure") {
        const { denied, detail } = fetched.failure;
        yield* Effect.logWarning("Sandbox files credentials unavailable", {
          mount: mount.path,
          denied,
          detail,
        });
        if (denied || (held && now >= held.expiresAt)) {
          const status = yield* release;
          if (status === "corrupt") {
            return yield* new SandboxFilesRecoveryError({
              path: mount.path,
              detail: "Writable mount ended with corrupt or unconfirmed cache state",
              fatal: true,
            });
          }
        }
      } else {
        // Always drain and release the previous mount before mounting a replacement, so sequential
        // writes never race across two independent caches. Recoverable dirty caches stay in place
        // and are resumed by the replacement rclone instance before publication.
        const status = yield* release;
        if (status === "corrupt") {
          return yield* new SandboxFilesRecoveryError({
            path: mount.path,
            detail: "Writable mount ended with corrupt or unconfirmed cache state",
            fatal: true,
          });
        }
        const scope = yield* Scope.make();
        const mounted = yield* deps.mount(toMountOptions(mount, fetched.success)).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
          Effect.result,
        );
        if (mounted._tag === "Failure") {
          const error = mounted.failure;
          if (error._tag === "SandboxFilesRecoveryError" && error.fatal) {
            return yield* error;
          }
          yield* Effect.logWarning("Sandbox files mount failed", {
            mount: mount.path,
            error: error._tag,
          });
        } else {
          const handle =
            typeof mounted.success === "string" ? { path: mounted.success } : mounted.success;
          held = {
            scope,
            renewAt: renewAtMs(fetched.success),
            expiresAt: Date.parse(fetched.success.Expiration),
            ...(handle.releaseStatus ? { releaseStatus: handle.releaseStatus } : {}),
            ...(handle.isHealthy ? { isHealthy: handle.isHealthy } : {}),
            ...(handle.awaitUnhealthy ? { awaitUnhealthy: handle.awaitUnhealthy } : {}),
          };
        }
      }
    }
    const tickSleep = Effect.sleep(TICK);
    if (held?.awaitUnhealthy) {
      yield* Effect.raceFirst(tickSleep, held.awaitUnhealthy);
    } else {
      yield* tickSleep;
    }
  }
});

export const runSandboxFiles = Effect.fn("SandboxFiles.run")(function* (
  deps: SandboxFilesDeps,
  project?: ProjectSlug,
) {
  const mounts = project === undefined ? SANDBOX_FILES_MOUNTS : [projectOutputsMount(project)];
  yield* Effect.forEach(
    mounts,
    (mount) => {
      const supervised = superviseSandboxFilesMount(deps, mount).pipe(Effect.scoped);
      // In single-project mode, propagate fatal recovery errors so the helper exits non-zero.
      // In default daemon mode, isolate fatal per-mount recovery/guard errors so healthy sibling
      // mounts stay active while the affected mount remains reserved as unavailable.
      if (project !== undefined) {
        return supervised;
      }
      return supervised.pipe(
        Effect.catchTags({
          SandboxFilesRecoveryError: (error) =>
            Effect.logError(
              "Sandbox mount halted pending recovery; keeping remaining mounts active",
              { mount: mount.path, mode: mount.mode, detail: error.detail },
            ).pipe(
              Effect.andThen(
                mount.mode === "read-write" && deps.onUnflushedExit
                  ? deps.onUnflushedExit(mount, "corrupt")
                  : Effect.void,
              ),
            ),
        }),
      );
    },
    { concurrency: "unbounded", discard: true },
  );
});
