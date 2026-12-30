// @effect-diagnostics nodeBuiltinImport:off - Direct filesystem and Node crypto for native R2 SigV4 sync.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { sign } from "@distilled.cloud/aws4signer";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

const REQUEST_TIMEOUT = "30 seconds";
const SYNC_CONCURRENCY = 4;
const ROOT_FILES = ["settings.json", "keybindings.json"] as const;
const SYNC_SUBTREES = ["attachments", "secrets"] as const;

export class SandboxBackupSyncError extends Schema.TaggedError<SandboxBackupSyncError>()(
  "SandboxBackupSyncError",
  { operation: Schema.Literals(["list", "get", "put", "delete"]), detail: Schema.String },
) {}

const isSyncError = Schema.is(SandboxBackupSyncError);
const sha256Hex = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");
const enc = (v: string) =>
  encodeURIComponent(v).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

export function signS3Request(input: {
  readonly method: "GET" | "PUT" | "DELETE";
  readonly credentials: SandboxBackupCredentials;
  readonly key?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | undefined;
  readonly nowMs: number;
}) {
  const endpoint = new URL(input.credentials.Endpoint);
  const encodedKey = input.key ? `/${input.key.split("/").map(enc).join("/")}` : "";
  const canonicalUri = `${endpoint.pathname.replace(/\/+$/, "")}/${enc(input.credentials.Bucket)}${encodedKey}`;
  const canonicalQuery = Object.entries(input.query ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${enc(k)}=${enc(v)}`)
    .join("&");
  return sign({
    method: input.method,
    url: `${endpoint.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`,
    service: "s3",
    region: "auto",
    accessKeyId: input.credentials.AccessKeyId,
    secretAccessKey: Redacted.make(input.credentials.SecretAccessKey),
    sessionToken: Redacted.make(input.credentials.Token),
    body: input.body,
    hashPayload: true,
    datetime: DateTime.formatIso(DateTime.makeUnsafe(input.nowMs)).replace(/[:-]|\.\d{3}/g, ""),
  });
}

const unescapeXml = (v: string) =>
  v
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

function parseListObjectsV2Xml(xml: string) {
  const keys = [...xml.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g)]
    .map((m) => m[1])
    .filter((v): v is string => v !== undefined)
    .map(unescapeXml);
  const truncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml);
  const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
  return {
    keys,
    nextContinuationToken: truncated && token !== undefined ? unescapeXml(token) : undefined,
  };
}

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
  const prefix = `${credentials.Prefix}files/`;
  const request = <A, E>(
    operation: SandboxBackupSyncError["operation"],
    options: Omit<Parameters<typeof signS3Request>[0], "credentials" | "nowMs">,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
  ) => {
    const fail = (detail: string) => new SandboxBackupSyncError({ operation, detail });
    return Effect.gen(function* () {
      const signed = yield* signS3Request({
        ...options,
        credentials,
        nowMs: yield* Clock.currentTimeMillis,
      });
      const req = HttpClientRequest.make(options.method)(signed.url, { headers: signed.headers });
      const response = yield* httpClient.execute(
        options.body
          ? HttpClientRequest.bodyUint8Array(req, options.body, "application/octet-stream")
          : req,
      );
      if (response.status < 200 || response.status >= 300) {
        return yield* fail(`R2 ${operation} returned HTTP ${response.status}`);
      }
      return yield* read(response);
    }).pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) =>
        isSyncError(error)
          ? error
          : fail(
              Cause.isTimeoutError(error)
                ? `R2 ${operation} request timed out`
                : `R2 ${operation} failed`,
            ),
      ),
    );
  };

  const list = Effect.gen(function* () {
    const files = [];
    let token: string | undefined;
    do {
      const query = { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) };
      const xml = yield* request("list", { method: "GET", query }, (r) => r.text);
      const page = parseListObjectsV2Xml(xml);
      for (const key of page.keys) {
        if (!key.startsWith(prefix)) continue;
        const relPath = key.slice(prefix.length);
        const fullPath = resolveSafeStatePath(stateDir, relPath);
        if (fullPath) files.push({ relPath, fullPath });
      }
      token = page.nextContinuationToken;
    } while (token);
    return files;
  });
  return {
    list,
    get: (path: string) =>
      request("get", { method: "GET", key: prefix + path }, (r) => r.arrayBuffer),
    put: (path: string, body: Uint8Array) =>
      request("put", { method: "PUT", key: prefix + path, body }, () => Effect.void),
    remove: (path: string) =>
      request("delete", { method: "DELETE", key: prefix + path }, () => Effect.void),
  };
}

export interface SandboxBackupSyncState {
  readonly digests: Map<string, { readonly digest: string; readonly version?: string | undefined }>;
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

function attachmentVersion(path: string, cutoffNs: bigint) {
  try {
    const stat = NodeFS.lstatSync(path, { bigint: true });
    // A rewrite in the same filesystem tick can retain both timestamps. Only trust
    // older change times, and fall back to hashing on coarse or missing metadata.
    if (
      !stat.isFile() ||
      stat.dev === 0n ||
      stat.ino === 0n ||
      stat.ctimeNs <= 0n ||
      stat.ctimeNs >= cutoffNs ||
      stat.ctimeNs % 1_000_000_000n === 0n
    )
      return undefined;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return undefined;
  }
}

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
        const bytes = new Uint8Array(yield* store.get(relPath));
        yield* Effect.sync(() => {
          NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true, mode: 0o700 });
          const tmp = `${destPath}.tmp.${process.pid}`;
          NodeFS.writeFileSync(tmp, bytes, { mode: 0o600 });
          NodeFS.renameSync(tmp, destPath);
          input.syncState?.digests.set(relPath, { digest: sha256Hex(bytes) });
        });
      }),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );
  if (input.syncState) input.syncState.remoteInventoryLoaded = true;
});

export const syncSandboxFiles = Effect.fn("SandboxBackupSync.sync")(function* (
  input: BackupTarget & {
    readonly syncState: SandboxBackupSyncState;
    readonly mode?: "periodic" | "shutdown";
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
      if (!input.syncState.digests.has(relPath))
        input.syncState.digests.set(relPath, { digest: "" });
    }
    input.syncState.remoteInventoryLoaded = true;
  }

  const cutoffNs = BigInt((yield* Clock.currentTimeMillis) - 2_000) * 1_000_000n;
  yield* Effect.forEach(
    localFiles,
    (file) =>
      Effect.gen(function* () {
        const previous = input.syncState.digests.get(file.relPath);
        const before =
          input.mode !== "shutdown" && file.relPath.startsWith("attachments/")
            ? attachmentVersion(file.fullPath, cutoffNs)
            : undefined;
        if (before !== undefined && before === previous?.version) return;
        const bytes = readFileOrNull(file.fullPath);
        if (bytes === null) return;
        const version =
          before !== undefined && before === attachmentVersion(file.fullPath, cutoffNs)
            ? before
            : undefined;
        const digest = sha256Hex(bytes);
        if (previous?.digest !== digest) yield* store.put(file.relPath, bytes);
        input.syncState.digests.set(file.relPath, { digest, version });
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
