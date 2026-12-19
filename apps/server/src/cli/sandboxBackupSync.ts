// @effect-diagnostics nodeBuiltinImport:off - Direct filesystem and Node crypto for R2 file sync.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as S3 from "@distilled.cloud/s3";
import { Credentials as S3Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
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

const sha256Hex = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

function resolveSafeStatePath(stateDir: string, rel: string): string | undefined {
  if (!rel || rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return undefined;
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return undefined;
  const root = NodePath.resolve(stateDir);
  const target = NodePath.resolve(root, ...segments);
  return target.startsWith(`${root}${NodePath.sep}`) ? target : undefined;
}

const isEnoent = (e: unknown) =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "ENOENT";

function collectLocalFiles(stateDir: string) {
  const results: Array<{ readonly relPath: string; readonly fullPath: string }> = [];
  for (const fileName of ROOT_FILES) {
    const fullPath = NodePath.join(stateDir, fileName);
    try {
      if (NodeFS.statSync(fullPath).isFile()) results.push({ relPath: fileName, fullPath });
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
  }
  const walk = (dir: string, prefix: string) => {
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
    for (const entry of entries) {
      // Uploads reserve .part for staging, but .tmp is a valid attachment extension.
      if (
        /\.tmp\.\d+$/.test(entry.name) ||
        (prefix.startsWith("secrets") && entry.name.endsWith(".tmp")) ||
        entry.name.endsWith(".part")
      )
        continue;
      const fullPath = NodePath.join(dir, entry.name);
      const relPath = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(fullPath, relPath);
      else if (entry.isFile()) results.push({ relPath, fullPath });
    }
  };
  for (const subtree of SYNC_SUBTREES) walk(NodePath.join(stateDir, subtree), subtree);
  return results;
}

interface BackupTarget {
  readonly httpClient: HttpClient.HttpClient;
  readonly credentials: SandboxBackupCredentials;
  readonly stateDir: string;
}

function backupStore({ credentials, httpClient, stateDir }: BackupTarget) {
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
        const fullPath = resolveSafeStatePath(stateDir, relPath);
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

const readFileOrNull = (filePath: string): Uint8Array | null => {
  try {
    return NodeFS.readFileSync(filePath);
  } catch {
    return null;
  }
};

export const restoreSandboxFiles = Effect.fn("SandboxBackupSync.restore")(function* (
  input: BackupTarget & {
    readonly syncState?: SandboxBackupSyncState | undefined;
  },
) {
  const store = backupStore(input);
  yield* Effect.forEach(
    yield* store.list,
    ({ relPath, fullPath: destPath }) =>
      Effect.gen(function* () {
        const bytes = yield* store.get(relPath);
        yield* Effect.sync(() => {
          NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true, mode: 0o700 });
          const tmp = `${destPath}.tmp.${process.pid}`;
          NodeFS.writeFileSync(tmp, bytes, { mode: 0o600 });
          NodeFS.renameSync(tmp, destPath);
          input.syncState?.digests.set(relPath, sha256Hex(bytes));
        });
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
  const store = backupStore(input);
  const localFiles = yield* Effect.try({
    try: () => collectLocalFiles(input.stateDir),
    catch: (error) =>
      new SandboxBackupSyncError({
        operation: "list",
        detail: `Failed to enumerate local state directory: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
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
        const bytes = readFileOrNull(file.fullPath);
        if (bytes === null) return;
        const digest = sha256Hex(bytes);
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
