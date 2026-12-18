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

export type WritableCacheState =
  | { readonly clean: true }
  | { readonly clean: false; readonly dirtyFiles: ReadonlyArray<string> };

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
// Fail closed on missing, unreadable, or dirty metadata so unuploaded writes are never deleted.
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
    const dirty = new Set<string>();
    const cleanMeta = new Set<string>();
    for (const rel of metaFiles) {
      const raw = yield* fs
        .readFileString(paths.join(metaRoot, rel))
        .pipe(Effect.catch(() => Effect.undefined));
      if (raw === undefined) {
        dirty.add(rel);
        continue;
      }
      const parsed = decodeVfsMeta(raw);
      if (Exit.isFailure(parsed) || parsed.value.Dirty !== false) {
        dirty.add(rel);
      } else {
        cleanMeta.add(rel);
      }
    }
    for (const rel of dataFiles) {
      if (!cleanMeta.has(rel)) {
        dirty.add(rel);
      }
    }
    if (dirty.size > 0) {
      return { clean: false, dirtyFiles: [...dirty].toSorted() } satisfies WritableCacheState;
    }
    return { clean: true } satisfies WritableCacheState;
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed({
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
            dirtyFiles: state.dirtyFiles,
          });
        }
        return state;
      }
      yield* Effect.sleep(Duration.millis(Math.min(pollMs, deadline - now)));
    }
  },
);

export const finalizeWritableCacheDir = Effect.fn("SandboxFiles.finalizeWritableCacheDir")(
  function* (cacheDir: string, mountPath: string, recoveryParentDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const state = yield* inspectWritableCacheDir(cacheDir);
    if (state.clean) {
      yield* fs.remove(cacheDir, { recursive: true }).pipe(Effect.ignore);
      return { preserved: false as const };
    }
    const now = yield* Clock.currentTimeMillis;
    const recovery = paths.join(
      recoveryParentDir,
      `.dirty-cache-recovery-${now}-${paths.basename(cacheDir)}`,
    );
    const preservedPath = yield* fs.rename(cacheDir, recovery).pipe(
      Effect.as(recovery),
      Effect.orElseSucceed(() => cacheDir),
    );
    yield* Effect.logError("Preserved unflushed sandbox output cache for recovery", {
      mount: mountPath,
      recovery: preservedPath,
      dirtyFiles: state.dirtyFiles,
    });
    return { preserved: true as const, recovery: preservedPath, dirtyFiles: state.dirtyFiles };
  },
);

export class SandboxFilesCredentialsError extends Schema.TaggedError<SandboxFilesCredentialsError>()(
  "SandboxFilesCredentialsError",
  { detail: Schema.String, denied: Schema.Boolean },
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

export interface SandboxFilesMountHandle {
  readonly path: string;
  readonly wasReleasedClean?: () => Effect.Effect<boolean>;
}

export interface SandboxFilesDeps {
  readonly mount: (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) => Effect.Effect<
    string | SandboxFilesMountHandle,
    Cloudflare.R2.MountError | PlatformError,
    Scope.Scope
  >;
  readonly fetchCredentials: (
    mount: SandboxFilesMount,
  ) => Effect.Effect<SandboxBackupCredentials, SandboxFilesCredentialsError>;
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
        readonly wasReleasedClean?: () => Effect.Effect<boolean>;
      }
    | undefined;
  const release = Effect.suspend(() => {
    const current = held;
    held = undefined;
    if (!current) return Effect.succeed(true);
    return Scope.close(current.scope, Exit.void).pipe(
      Effect.andThen(current.wasReleasedClean ? current.wasReleasedClean() : Effect.succeed(true)),
    );
  }).pipe(Effect.uninterruptible);
  yield* Effect.addFinalizer(() => release.pipe(Effect.asVoid));

  for (;;) {
    const now = yield* Clock.currentTimeMillis;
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
          const clean = yield* release;
          if (!clean) {
            yield* Effect.logError(
              "Stopping sandbox mount supervision after unflushed writeback; preserved dirty cache for recovery",
              { mount: mount.path },
            );
            return;
          }
        }
      } else {
        // Always drain and confirm writeback on the previous mount before publishing a replacement,
        // so sequential writes never observe stale R2 state through a second independent cache.
        const clean = yield* release;
        if (!clean) {
          yield* Effect.logError(
            "Stopping sandbox mount supervision after unflushed writeback; preserved dirty cache for recovery",
            { mount: mount.path },
          );
          return;
        }
        const scope = yield* Scope.make();
        const mounted = yield* deps.mount(toMountOptions(mount, fetched.success)).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
          Effect.result,
        );
        if (mounted._tag === "Failure") {
          yield* Effect.logWarning("Sandbox files mount failed", {
            mount: mount.path,
            error: mounted.failure._tag,
          });
        } else {
          const handle =
            typeof mounted.success === "string" ? { path: mounted.success } : mounted.success;
          held = {
            scope,
            renewAt: renewAtMs(fetched.success),
            expiresAt: Date.parse(fetched.success.Expiration),
            ...(handle.wasReleasedClean ? { wasReleasedClean: handle.wasReleasedClean } : {}),
          };
        }
      }
    }
    yield* Effect.sleep(TICK);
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
