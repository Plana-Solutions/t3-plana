import { decodePolicyJsonExit } from "@t3tools/shared/managedPolicyDocument";
import { HOST_POLICY_CAPABILITY_HEADERS, ManagedPolicyDocument } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export interface RemotePolicySourceOptions {
  readonly url: string;
  /** Null defers the request until the relay is linked. Undefined permits an anonymous request. */
  readonly bearerToken?: Effect.Effect<Redacted.Redacted<string> | null | undefined>;
  readonly enrollment?: Effect.Effect<ManagedPolicyDocument | undefined, ManagedPolicyFileError>;
  readonly cachePath?: string | undefined;
  readonly bootRetries?: number | undefined;
  readonly bootRetryDelay?: Duration.Input | undefined;
}

const REMOTE_POLICY_MAX_CHARACTERS = 1024 * 1024;
const REMOTE_POLICY_TIMEOUT = Duration.seconds(10);
const REMOTE_POLICY_POLL_INTERVAL = Duration.seconds(30);
const PersistedPolicyCacheSchema = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    etag: Schema.optionalKey(Schema.String),
    document: ManagedPolicyDocument,
  }),
);
type CacheEntry = typeof PersistedPolicyCacheSchema.Type;
const decodePersistedCache = Schema.decodeEffect(PersistedPolicyCacheSchema);
const encodePersistedCache = Schema.encodeEffect(PersistedPolicyCacheSchema);

// Unconditional HTTPS so fork builds stamped with telemetryChannel="dev" never allow cleartext policy.
export const isAllowedRemotePolicyUrl = (rawUrl: string): boolean =>
  URL.parse(rawUrl)?.protocol === "https:";

const isPolicyFileError = Schema.is(ManagedPolicyFileError);

const timed = <A, E>(effect: Effect.Effect<A, E>, failReason: string, timeoutReason: string) =>
  effect.pipe(
    Effect.mapError((cause) =>
      isPolicyFileError(cause)
        ? cause
        : { _tag: "Unreachable" as const, reason: failReason, cause },
    ),
    Effect.timeoutOrElse({
      duration: REMOTE_POLICY_TIMEOUT,
      orElse: () => Effect.fail({ _tag: "Unreachable" as const, reason: timeoutReason }),
    }),
  );

export const makeRemotePolicySource = Effect.fn("RemotePolicySource.make")(function* (
  options: RemotePolicySourceOptions,
) {
  const client = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const sandboxUpdates = (yield* HostProcess.Environment).T3CODE_SANDBOX_UPDATES === "1";
  // Undefined until the initial read completes, null after an unmanaged start.
  let cache: CacheEntry | null | undefined;
  const bootRetries = options.bootRetries ?? 3;
  const bootRetryDelay = Duration.fromInputUnsafe(options.bootRetryDelay ?? Duration.seconds(1));

  const { cachePath } = options;
  const readPersistedCache = cachePath
    ? fs.readFileString(cachePath).pipe(
        Effect.flatMap(decodePersistedCache),
        Effect.map((entry) => (entry.url === options.url ? entry : undefined)),
        Effect.orElseSucceed(() => undefined),
      )
    : Effect.undefined;

  // Best-effort atomic write; never fail a live policy load because of disk IO.
  const writePersistedCache = (entry: CacheEntry) =>
    cachePath
      ? Effect.gen(function* () {
          yield* fs.makeDirectory(pathService.dirname(cachePath), { recursive: true, mode: 0o700 });
          yield* writeFileStringAtomically({
            filePath: cachePath,
            contents: yield* encodePersistedCache(entry),
          });
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, pathService),
          Effect.ignore,
        )
      : Effect.void;

  // Neither a disk entry nor a fresh ETag is usable until the sandbox accepts the policy.
  const candidate = (entry: CacheEntry, persist = false) => ({
    path: entry.url,
    document: entry.document,
    accept: Effect.suspend(() => {
      cache = entry;
      return persist ? writePersistedCache(entry) : Effect.void;
    }),
  });

  const path = options.url;
  const missing = Effect.fnUntraced(function* (deferred: boolean) {
    if (cache && deferred && !sandboxUpdates) return { path, document: cache.document };
    const persisted = cache === undefined ? yield* readPersistedCache : undefined;
    if (deferred && persisted) return candidate(persisted);
    // A 404 can mean access was revoked. Never restore credentials or drop locks in that case.
    if (cache || persisted) {
      return yield* new ManagedPolicyFileError({
        path,
        reason: deferred ? "Policy credentials unavailable" : "HTTP 404",
      });
    }
    cache = null;
    return { path, document: undefined };
  });

  const read = Effect.gen(function* () {
    let req = HttpClientRequest.get(path).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
      // Older hosts reject unknown managed policy fields.
      HttpClientRequest.setHeader(HOST_POLICY_CAPABILITY_HEADERS.lockedModel, "1"),
    );
    const token = options.bearerToken && (yield* options.bearerToken);
    if (token === null) return yield* missing(true);
    if (token) req = HttpClientRequest.bearerToken(req, token);
    if (cache?.etag) req = HttpClientRequest.setHeader(req, "if-none-match", cache.etag);

    const res = yield* timed(
      client.execute(req),
      "remote policy request failed",
      "remote policy request timed out",
    );
    if (res.status === 401 && cache === undefined && options.enrollment) {
      // Mark startup complete in memory. An enrollment read must never replace the on-disk policy.
      const document = yield* options.enrollment;
      if (document !== undefined) return candidate({ url: path, document });
    }
    if (res.status === 304) {
      if (!cache) {
        return yield* new ManagedPolicyFileError({
          path,
          reason: "HTTP 304 received without a previously validated policy",
        });
      }
      return { path, document: cache.document };
    }
    if (res.status === 404) return yield* missing(false);
    if (res.status >= 500)
      return yield* Effect.fail({ _tag: "Unreachable" as const, reason: `HTTP ${res.status}` });
    if (res.status < 200 || res.status >= 300 || res.status === 204) {
      return yield* new ManagedPolicyFileError({ path, reason: `HTTP ${res.status}` });
    }
    const text = yield* timed(
      res.stream.pipe(
        Stream.decodeText(),
        Stream.runFoldEffect(
          () => "",
          (text, chunk) =>
            text.length + chunk.length > REMOTE_POLICY_MAX_CHARACTERS
              ? Effect.fail(
                  new ManagedPolicyFileError({ path, reason: "remote policy is too large" }),
                )
              : Effect.succeed(text + chunk),
        ),
      ),
      "failed to read remote policy body",
      "timed out reading remote policy body",
    );
    const decoded = decodePolicyJsonExit(text);
    if (Exit.isFailure(decoded)) {
      return yield* new ManagedPolicyFileError({
        path,
        reason: "response does not match ManagedPolicyDocument schema",
        cause: decoded.cause,
      });
    }
    const etag = res.headers.etag;
    return candidate({ url: path, document: decoded.value, ...(etag ? { etag } : {}) }, true);
  }).pipe(
    Effect.retry({
      ...(Duration.toMillis(bootRetryDelay) > 0
        ? { schedule: Schedule.spaced(bootRetryDelay) }
        : {}),
      times: bootRetries,
      while: (error) => cache === undefined && error._tag === "Unreachable",
    }),
    Effect.catchTags({
      Unreachable: Effect.fnUntraced(function* (error) {
        const persisted =
          cache || (sandboxUpdates && cache === null) ? undefined : yield* readPersistedCache;
        if (!persisted) {
          return yield* new ManagedPolicyFileError({
            path,
            reason: error.reason,
            cause: "cause" in error ? error.cause : undefined,
          });
        }
        yield* Effect.logWarning(
          "Remote managed policy is unreachable at boot; falling back to persisted policy cache.",
          { url: path, reason: error.reason },
        );
        return candidate(persisted);
      }),
    }),
    Effect.withSpan("RemotePolicySource.read"),
    // Refuse redirects so an HTTPS policy endpoint cannot redirect to cleartext HTTP.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );

  return {
    read,
    watch: Stream.tick(REMOTE_POLICY_POLL_INTERVAL).pipe(Stream.drop(1), Stream.as(undefined)),
  };
});
