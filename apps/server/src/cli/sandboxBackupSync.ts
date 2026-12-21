import * as S3 from "@distilled.cloud/s3";
import { Credentials as S3Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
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

const sha256Hex = Effect.fn("SandboxBackupSync.sha256Hex")(function* (data: Uint8Array) {
  const digest = yield* Digest.Digest;
  return Hex.encode(yield* digest.digest(Digest.sha256, data));
});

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
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const results: Array<{ readonly relPath: string; readonly fullPath: string }> = [];
  for (const fileName of ROOT_FILES) {
    const fullPath = path.join(stateDir, fileName);
    const info = yield* fs.stat(fullPath).pipe(
      Effect.map((stat) => stat.type),
      Effect.catchIf(isNotFound, () => Effect.undefined),
    );
    if (info === "File") results.push({ relPath: fileName, fullPath });
  }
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
        else if (entry.type === "File") results.push({ relPath, fullPath });
      }
    });
  for (const subtree of SYNC_SUBTREES) yield* walk(path.join(stateDir, subtree), subtree);
  return results;
});

interface BackupTarget {
  readonly httpClient: HttpClient.HttpClient;
  readonly credentials: SandboxBackupCredentials;
  readonly stateDir: string;
}

function backupStore(path: Path.Path, { credentials, httpClient, stateDir }: BackupTarget) {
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
              : `R2 ${operation} failed (${hasTag(error) ? error._tag : "unknown"})`,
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

const hasTag = (u: unknown): u is { readonly _tag: string } =>
  typeof u === "object" && u !== null && typeof (u as { _tag?: unknown })._tag === "string";

export interface SandboxBackupSyncState {
  readonly digests: Map<string, string>;
  remoteInventoryLoaded: boolean;
}

export const createSandboxBackupSyncState = (): SandboxBackupSyncState => ({
  digests: new Map(),
  remoteInventoryLoaded: false,
});

export const restoreSandboxFiles = Effect.fn("SandboxBackupSync.restore")(function* (
  input: BackupTarget & {
    readonly syncState?: SandboxBackupSyncState | undefined;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = backupStore(path, input);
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
        input.syncState?.digests.set(relPath, yield* sha256Hex(bytes));
      }),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );
  if (input.syncState) input.syncState.remoteInventoryLoaded = true;
});

export const syncSandboxFiles = Effect.fn("SandboxBackupSync.sync")(function* (
  input: BackupTarget & {
    readonly syncState: SandboxBackupSyncState;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const store = backupStore(yield* Path.Path, input);
  const localFiles = yield* collectLocalFiles(input.stateDir).pipe(
    Effect.mapError(
      (error) =>
        new SandboxBackupSyncError({
          operation: "list",
          detail: `Failed to enumerate local state directory: ${error.message}`,
        }),
    ),
  );
  const presentRelPaths = new Set(localFiles.map((f) => f.relPath));

  if (!input.syncState.remoteInventoryLoaded) {
    for (const { relPath } of yield* store.list) {
      if (!input.syncState.digests.has(relPath)) input.syncState.digests.set(relPath, "");
    }
    input.syncState.remoteInventoryLoaded = true;
  }

  yield* Effect.forEach(
    localFiles,
    (file) =>
      Effect.gen(function* () {
        const bytes = yield* fs.readFile(file.fullPath).pipe(Effect.orElseSucceed(() => null));
        if (bytes === null) return;
        const digest = yield* sha256Hex(bytes);
        if (input.syncState.digests.get(file.relPath) === digest) return;
        yield* store.put(file.relPath, bytes);
        input.syncState.digests.set(file.relPath, digest);
      }),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );

  yield* Effect.forEach(
    [...input.syncState.digests.keys()].filter((rel) => !presentRelPaths.has(rel)),
    (rel) =>
      store
        .remove(rel)
        .pipe(Effect.andThen(Effect.sync(() => input.syncState.digests.delete(rel)))),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );
});
