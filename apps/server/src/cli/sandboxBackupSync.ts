// @effect-diagnostics nodeBuiltinImport:off - Direct filesystem and Node crypto for native R2 SigV4 sync.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

const R2_REGION = "auto";
const R2_SERVICE = "s3";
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
const hmac = (key: string | Uint8Array, data: string) =>
  NodeCrypto.createHmac("sha256", key).update(data).digest();
const enc = (v: string) =>
  encodeURIComponent(v).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

export interface SignedS3Request {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export function signS3Request(input: {
  readonly method: "GET" | "PUT" | "DELETE";
  readonly credentials: SandboxBackupCredentials;
  readonly key?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | undefined;
  readonly nowMs: number;
}): SignedS3Request {
  const endpoint = new URL(input.credentials.Endpoint);
  const encodedKey = input.key ? `/${input.key.split("/").map(enc).join("/")}` : "";
  const canonicalUri = `${endpoint.pathname.replace(/\/+$/, "")}/${enc(input.credentials.Bucket)}${encodedKey}`;
  const canonicalQuery = Object.entries(input.query ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${enc(k)}=${enc(v)}`)
    .join("&");
  const payloadHash = sha256Hex(input.body ?? new Uint8Array(0));
  const amzDate = DateTime.formatIso(DateTime.makeUnsafe(input.nowMs)).replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const signedMap: Record<string, string> = {
    host: endpoint.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(input.credentials.Token ? { "x-amz-security-token": input.credentials.Token } : {}),
  };
  const names = Object.keys(signedMap).sort();
  const signedHeaders = names.join(";");
  const canonical = [
    input.method,
    canonicalUri,
    canonicalQuery,
    names.map((n) => `${n}:${signedMap[n]}\n`).join(""),
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`;
  const signingKey = [dateStamp, R2_REGION, R2_SERVICE, "aws4_request"].reduce<string | Uint8Array>(
    (k, part) => hmac(k, part),
    `AWS4${input.credentials.SecretAccessKey}`,
  );
  const signature = NodeCrypto.createHmac("sha256", signingKey)
    .update(`AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonical)}`)
    .digest("hex");
  const { host: _host, ...headers } = signedMap;
  return {
    url: `${endpoint.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`,
    headers: {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.AccessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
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
      if (entry.name.endsWith(".tmp") || entry.name.includes(".tmp.")) continue;
      const fullPath = NodePath.join(dir, entry.name);
      const relPath = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(fullPath, relPath);
      else if (entry.isFile()) results.push({ relPath, fullPath });
    }
  };
  for (const subtree of SYNC_SUBTREES) walk(NodePath.join(stateDir, subtree), subtree);
  return results;
}

const executeSigned = Effect.fn("SandboxBackupSync.executeSigned")(function* <
  A = void,
  E = never,
>(input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly operation: SandboxBackupSyncError["operation"];
  readonly method: "GET" | "PUT" | "DELETE";
  readonly credentials: SandboxBackupCredentials;
  readonly key?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | undefined;
  readonly readBody?:
    | ((r: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>)
    | undefined;
}) {
  const signed = signS3Request({ ...input, nowMs: yield* Clock.currentTimeMillis });
  let req = HttpClientRequest.make(input.method)(signed.url).pipe(
    HttpClientRequest.setHeaders(signed.headers),
  );
  if (input.body !== undefined) {
    req = HttpClientRequest.bodyUint8Array(req, input.body, "application/octet-stream");
  }
  return yield* Effect.gen(function* () {
    const res = yield* input.httpClient.execute(req);
    if (res.status < 200 || res.status >= 300) {
      return yield* new SandboxBackupSyncError({
        operation: input.operation,
        detail: `R2 ${input.operation} returned HTTP ${res.status}`,
      });
    }
    return input.readBody ? yield* input.readBody(res) : (undefined as A);
  }).pipe(
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new SandboxBackupSyncError({
            operation: input.operation,
            detail: `R2 ${input.operation} request timed out`,
          }),
        ),
    }),
    Effect.mapError((error) =>
      isSyncError(error)
        ? error
        : new SandboxBackupSyncError({ operation: input.operation, detail: String(error) }),
    ),
  );
});

const listRemoteKeys = Effect.fn("SandboxBackupSync.listRemoteKeys")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly credentials: SandboxBackupCredentials;
}) {
  const prefix = `${input.credentials.Prefix}files/`;
  const allKeys: Array<string> = [];
  let token: string | undefined;
  for (;;) {
    const xml = yield* executeSigned({
      ...input,
      operation: "list",
      method: "GET",
      query: { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) },
      readBody: (r) => r.text,
    });
    const parsed = parseListObjectsV2Xml(xml);
    allKeys.push(...parsed.keys);
    if (!parsed.nextContinuationToken) return allKeys;
    token = parsed.nextContinuationToken;
  }
});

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

export const restoreSandboxFiles = Effect.fn("SandboxBackupSync.restore")(function* (input: {
  readonly stateDir: string;
  readonly credentials: SandboxBackupCredentials;
  readonly httpClient: HttpClient.HttpClient;
  readonly syncState?: SandboxBackupSyncState | undefined;
}) {
  const prefix = `${input.credentials.Prefix}files/`;
  const allKeys = yield* listRemoteKeys(input);
  yield* Effect.forEach(
    allKeys,
    (objectKey) =>
      Effect.gen(function* () {
        if (!objectKey.startsWith(prefix)) return;
        const relPath = objectKey.slice(prefix.length);
        const destPath = resolveSafeStatePath(input.stateDir, relPath);
        if (!destPath) return;
        const bytes = new Uint8Array(
          yield* executeSigned({
            httpClient: input.httpClient,
            operation: "get",
            method: "GET",
            credentials: input.credentials,
            key: objectKey,
            readBody: (r) => r.arrayBuffer,
          }),
        );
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

export const syncSandboxFiles = Effect.fn("SandboxBackupSync.sync")(function* (input: {
  readonly stateDir: string;
  readonly credentials: SandboxBackupCredentials;
  readonly httpClient: HttpClient.HttpClient;
  readonly syncState: SandboxBackupSyncState;
}) {
  const prefix = `${input.credentials.Prefix}files/`;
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
    for (const objectKey of yield* listRemoteKeys(input)) {
      if (!objectKey.startsWith(prefix)) continue;
      const rel = objectKey.slice(prefix.length);
      if (resolveSafeStatePath(input.stateDir, rel) && !input.syncState.digests.has(rel)) {
        input.syncState.digests.set(rel, "");
      }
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
        yield* executeSigned({
          httpClient: input.httpClient,
          operation: "put",
          method: "PUT",
          credentials: input.credentials,
          key: `${prefix}${file.relPath}`,
          body: bytes,
        });
        input.syncState.digests.set(file.relPath, digest);
      }),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );

  yield* Effect.forEach(
    [...input.syncState.digests.keys()].filter((rel) => !presentRelPaths.has(rel)),
    (rel) =>
      executeSigned({
        httpClient: input.httpClient,
        operation: "delete",
        method: "DELETE",
        credentials: input.credentials,
        key: `${prefix}${rel}`,
      }).pipe(Effect.andThen(Effect.sync(() => input.syncState.digests.delete(rel)))),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );
});
