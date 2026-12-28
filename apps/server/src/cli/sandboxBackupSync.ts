import * as S3 from "@distilled.cloud/s3";
import { Credentials as S3Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

const REQUEST_TIMEOUT = "30 seconds";
const SYNC_CONCURRENCY = 4;
const ROOT_FILES = ["settings.json", "keybindings.json"] as const;
const SYNC_SUBTREES = ["attachments", "secrets"] as const;

export class SandboxBackupSyncError extends Schema.TaggedError<SandboxBackupSyncError>()(
  "SandboxBackupSyncError",
  { operation: Schema.Literals(["list", "get", "put", "delete"]), detail: Schema.String },
) {}

function resolveSafeStatePath(path: Path.Path, stateDir: string, rel: string): string | undefined {
  if (!rel || rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return undefined;
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return undefined;
  const root = path.resolve(stateDir);
  const target = path.resolve(root, ...segments);
  return target.startsWith(`${root}${path.sep}`) ? target : undefined;
}

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const collectLocalFiles = Effect.fn("SandboxBackupSync.collectLocalFiles")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  rootStats?: Map<string, FileSystem.File.Info>,
  retryFiles?: ReadonlyArray<string>,
) {
  const results = new Map<string, string>();
  for (const fileName of retryFiles ?? ROOT_FILES) {
    const fullPath = path.join(stateDir, fileName);
    const info = yield* fs.stat(fullPath).pipe(Effect.catchIf(isNotFound, () => Effect.undefined));
    if (info?.type === "File") {
      results.set(fileName, fullPath);
      rootStats?.set(fileName, info);
    }
  }
  if (retryFiles) return results;
  const walk: (dir: string, prefix: string) => Effect.Effect<void, PlatformError.PlatformError> =
    Effect.fn("SandboxBackupSync.walk")(function* (dir, prefix) {
      const entries = yield* fs
        .readDirectoryEntries(dir)
        .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([])));
      for (const entry of entries) {
        // Uploads reserve .part for staging, but .tmp is a valid attachment extension.
        if (
          /\.tmp\.\d+$/.test(entry.name) ||
          (prefix.startsWith("secrets") && entry.name.endsWith(".tmp")) ||
          entry.name.endsWith(".part")
        )
          continue;
        const fullPath = path.join(dir, entry.name);
        const relPath = `${prefix}/${entry.name}`;
        if (entry.type === "Directory") yield* walk(fullPath, relPath);
        else if (entry.type === "File") results.set(relPath, fullPath);
      }
    });
  for (const subtree of SYNC_SUBTREES) yield* walk(path.join(stateDir, subtree), subtree);
  return results;
});

function backupStore(
  path: Path.Path,
  stateDir: string,
  httpClient: HttpClient.HttpClient,
  credentials: SandboxBackupCredentials,
) {
  const Bucket = credentials.Bucket;
  const prefix = `${credentials.Prefix}files/`;
  const provideR2 = <A, E>(
    operation: SandboxBackupSyncError["operation"],
    effect: Effect.Effect<A, E, S3Credentials | HttpClient.HttpClient>,
  ) =>
    effect.pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError(
        (error) =>
          new SandboxBackupSyncError({
            operation,
            detail: Cause.isTimeoutError(error)
              ? `R2 ${operation} request timed out`
              : `R2 ${operation} failed (${Predicate.hasProperty(error, "_tag") && typeof error._tag === "string" ? error._tag : "unknown"})`,
          }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(
        S3Credentials,
        Effect.succeed({
          accessKeyId: Redacted.make(credentials.AccessKeyId),
          secretAccessKey: Redacted.make(credentials.SecretAccessKey),
          sessionToken: Redacted.make(credentials.Token),
          region: "auto",
        }),
      ),
      Effect.provideService(Endpoint, Effect.succeed(credentials.Endpoint.replace(/\/+$/, ""))),
    );

  const list = S3.listObjectsV2.pages({ Bucket, Prefix: prefix }).pipe(
    Stream.flatMap((page) => Stream.fromIterable(page.Contents ?? [])),
    Stream.runFold(
      () => [] as Array<{ readonly relPath: string; readonly fullPath: string }>,
      (files, { Key }) => {
        if (!Key?.startsWith(prefix)) return files;
        const relPath = Key.slice(prefix.length);
        const fullPath = resolveSafeStatePath(path, stateDir, relPath);
        if (fullPath) files.push({ relPath, fullPath });
        return files;
      },
    ),
    (effect) => provideR2("list", effect),
  );
  return {
    list,
    get: (path: string) =>
      provideR2(
        "get",
        S3.getObject({ Bucket, Key: prefix + path }).pipe(
          Effect.flatMap(({ Body }) =>
            Body ? Stream.mkUint8Array(Body) : Effect.succeed(new Uint8Array()),
          ),
        ),
      ),
    put: (path: string, Body: Uint8Array) =>
      provideR2("put", S3.putObject({ Bucket, Key: prefix + path, Body })),
    remove: (path: string) => provideR2("delete", S3.deleteObject({ Bucket, Key: prefix + path })),
  };
}

export const makeSandboxBackupSync = Effect.fn("SandboxBackupSync.make")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const sha256Hex = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  let inventory: Map<string, string> | undefined;
  let replacedRoots: ReadonlyArray<string> | undefined;
  const restore = Effect.fn("SandboxBackupSync.restore")(function* (
    credentials: SandboxBackupCredentials,
  ) {
    const store = backupStore(path, stateDir, http, credentials);
    const restored = new Map<string, string>();
    yield* Effect.forEach(
      yield* store.list,
      ({ relPath, fullPath: destPath }) =>
        Effect.gen(function* () {
          const bytes = yield* store.get(relPath);
          yield* Effect.gen(function* () {
            yield* fs.makeDirectory(path.dirname(destPath), { recursive: true, mode: 0o700 });
            const tmp = `${destPath}.tmp.${process.pid}`;
            yield* fs.writeFile(tmp, bytes, { mode: 0o600 });
            yield* fs.rename(tmp, destPath);
          }).pipe(
            Effect.mapError(
              (error) =>
                new SandboxBackupSyncError({
                  operation: "get",
                  detail: `Failed to write restored file: ${error.message}`,
                }),
            ),
          );
          restored.set(relPath, yield* sha256Hex(bytes));
        }),
      { concurrency: SYNC_CONCURRENCY, discard: true },
    );
    inventory = restored;
  });

  const sync = Effect.fn("SandboxBackupSync.sync")(function* (
    credentials: SandboxBackupCredentials,
    mode?: "recovery",
  ) {
    const store = backupStore(path, stateDir, http, credentials);
    // Only the two root files already have metadata from enumeration.
    const rootStats =
      mode === "recovery" && inventory === undefined
        ? new Map<string, FileSystem.File.Info>()
        : undefined;
    const retryFiles = mode === "recovery" ? replacedRoots : undefined;
    replacedRoots = undefined;
    const localFiles = yield* collectLocalFiles(fs, path, stateDir, rootStats, retryFiles).pipe(
      Effect.mapError(
        (error) =>
          new SandboxBackupSyncError({
            operation: "list",
            detail: `Failed to enumerate local state directory: ${error.message}`,
          }),
      ),
    );
    // An existing disk did not run restore. Reconcile stale objects on its first sync.
    const digests = (inventory ??= new Map(
      (yield* store.list).map(({ relPath }) => [relPath, ""]),
    ));
    let unreadable = 0;
    yield* Effect.forEach(
      localFiles,
      ([relPath, fullPath]) =>
        Effect.gen(function* () {
          const bytes = yield* fs.readFile(fullPath).pipe(
            Effect.orElseSucceed((error) => {
              if (!isNotFound(error)) unreadable++;
              return null;
            }),
          );
          if (bytes === null) return;
          const digest = yield* sha256Hex(bytes);
          if (digests.get(relPath) === digest) return;
          yield* store.put(relPath, bytes);
          digests.set(relPath, digest);
        }),
      { concurrency: SYNC_CONCURRENCY, discard: true },
    );

    yield* Effect.forEach(
      // A targeted retry has no inventory of paths outside the replacement.
      (retryFiles ? [] : [...digests.keys()]).filter((rel) => {
        if (localFiles.has(rel)) return false;
        // A root file just uploaded may be missing mid-replacement. Leave deletion to normal sync.
        if (mode === "recovery" && digests.get(rel) && ROOT_FILES.some((name) => name === rel))
          return false;
        return true;
      }),
      (rel) => store.remove(rel).pipe(Effect.andThen(Effect.sync(() => digests.delete(rel)))),
      { concurrency: SYNC_CONCURRENCY, discard: true },
    );

    // Finish reconciling other files before allowing the recovery worker to retry this pass.
    if (unreadable > 0) {
      return yield* new SandboxBackupSyncError({
        operation: "put",
        detail: `Backup skipped unreadable local files (count=${unreadable}).`,
      });
    }

    if (rootStats) {
      const replaced: Array<string> = [];
      for (const [name, before] of rootStats) {
        // A nonempty digest on the initial pass means the PUT succeeded.
        if (!digests.get(name)) continue;
        const after = yield* fs.stat(path.join(stateDir, name)).pipe(
          Effect.mapError(
            () =>
              new SandboxBackupSyncError({
                operation: "put",
                detail: "Could not verify local settings or keybindings during recovery.",
              }),
          ),
        );
        if (
          after.size !== before.size ||
          !Equal.equals(after.ino, before.ino) ||
          !Equal.equals(after.mtime, before.mtime)
        ) {
          return yield* new SandboxBackupSyncError({
            operation: "put",
            detail: "Local settings or keybindings changed during recovery.",
          });
        }
        if (after.dev !== before.dev || !Equal.equals(after.birthtime, before.birthtime)) {
          replaced.push(name);
        }
      }
      if (replaced.length > 0) {
        replacedRoots = replaced;
        return yield* new SandboxBackupSyncError({
          operation: "put",
          detail: "Local settings or keybindings were replaced during recovery.",
        });
      }
    }
  });
  return { restore, sync };
});
