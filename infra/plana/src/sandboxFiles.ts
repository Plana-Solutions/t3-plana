// @effect-diagnostics nodeBuiltinImport:off - Sandbox files daemon runs under Node 22+ in the Daytona sandbox.
import * as NodeSqlite from "node:sqlite";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { type ProjectSlug, SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import { SANDBOX_FILES_ROOT, SANDBOX_OUTPUTS_PATH } from "@t3tools/shared/sandboxOutputs";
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

const decodeVfsMeta = Schema.decodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      Dirty: Schema.Boolean,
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

export const writableMountLockPath = (paths: Path.Path, mountPath: string): string =>
  paths.join(paths.dirname(mountPath), `.lock-${paths.basename(mountPath)}.sqlite`);

export const writableCacheDirFor = (paths: Path.Path, mountPath: string): string =>
  paths.join(paths.dirname(mountPath), `.cache-${paths.basename(mountPath)}`);

export const writableRecoveryMarkerFor = (paths: Path.Path, mountPath: string): string =>
  paths.join(paths.dirname(mountPath), `.recovery-required-${paths.basename(mountPath)}.json`);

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
  if (!rootExists) return [] as Array<string>;
  const files: Array<string> = [];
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
        files.push(rel);
      }
    }
  }
  return files;
});

// rclone's VFS full cache writes data under `<cacheDir>/vfs/...` and JSON metadata with
// `Dirty: true` under `<cacheDir>/vfsMeta/...` until upload completes (`Dirty: false`).
// Distinguish recoverable valid `Dirty: true` entries from corrupt/orphan cache files.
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
    const validDirty = new Set<string>();
    const validMeta = new Set<string>();
    const corrupt = new Set<string>();
    for (const rel of metaFiles) {
      const raw = yield* fs
        .readFileString(paths.join(metaRoot, rel))
        .pipe(Effect.catch(() => Effect.undefined));
      if (raw === undefined) {
        corrupt.add(rel);
        continue;
      }
      const parsed = decodeVfsMeta(raw);
      if (Exit.isFailure(parsed)) {
        corrupt.add(rel);
      } else {
        validMeta.add(rel);
        if (parsed.value.Dirty) {
          validDirty.add(rel);
        }
      }
    }
    for (const rel of dataFiles) {
      if (!validMeta.has(rel)) {
        corrupt.add(rel);
      }
    }
    if (corrupt.size > 0) {
      return {
        status: "corrupt",
        clean: false,
        dirtyFiles: [...new Set([...corrupt, ...validDirty])].toSorted(),
      } satisfies WritableCacheState;
    }
    if (validDirty.size > 0) {
      return {
        status: "dirty",
        clean: false,
        dirtyFiles: [...validDirty].toSorted(),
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
  const preservedPath = yield* fs.rename(cacheDir, recovery).pipe(
    Effect.as(recovery),
    Effect.orElseSucceed(() => cacheDir),
  );
  const marker = writableRecoveryMarkerFor(paths, mountPath);
  const markerPayload = yield* encodeRecoveryMarker({
    mount: mountPath,
    recovery: preservedPath,
    dirtyFiles,
    recordedAtMs: now,
  }).pipe(Effect.orElseSucceed(() => ""));
  yield* fs.writeFileString(marker, markerPayload).pipe(Effect.ignore);
  yield* Effect.logError("Quarantined unreadable or unconfirmed sandbox output cache", {
    mount: mountPath,
    recovery: preservedPath,
    marker,
    dirtyFiles,
  });
  return { preservedPath, marker };
});

export const prepareWritableCacheDir = Effect.fn("SandboxFiles.prepareWritableCacheDir")(function* (
  cacheDir: string,
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const marker = writableRecoveryMarkerFor(paths, mountPath);
  if (yield* fs.exists(marker)) {
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Unreconciled recovery marker exists at ${marker}; reconcile preserved files before remounting`,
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
  const release = Effect.suspend(() => {
    const current = held;
    held = undefined;
    if (!current) return Effect.succeed<MountReleaseStatus>("clean");
    return Scope.close(current.scope, Exit.void).pipe(
      Effect.andThen(
        current.releaseStatus
          ? current.releaseStatus()
          : Effect.succeed<MountReleaseStatus>("clean"),
      ),
    );
  }).pipe(Effect.uninterruptible);
  yield* Effect.addFinalizer(() =>
    release.pipe(
      Effect.flatMap((status) =>
        status !== "clean" && deps.onUnflushedExit
          ? deps.onUnflushedExit(mount, status)
          : Effect.void,
      ),
    ),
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
  yield* Effect.forEach(
    project === undefined ? SANDBOX_FILES_MOUNTS : [projectOutputsMount(project)],
    (mount) => superviseSandboxFilesMount(deps, mount).pipe(Effect.scoped),
    { concurrency: "unbounded", discard: true },
  );
});
