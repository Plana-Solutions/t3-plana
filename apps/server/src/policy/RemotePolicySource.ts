import {
  HOST_POLICY_CAPABILITY_HEADERS,
  ManagedPolicyDocument,
  PLANA_ANALYTICS_HEADER,
  PlanaAnalyticsContext,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export interface RemotePolicySourceOptions {
  readonly url: string;
  readonly bearerToken?: string | undefined;
  readonly resolveHeaders?:
    | (() => Effect.Effect<Readonly<Record<string, string>> | null>)
    | undefined;
  readonly pollInterval?: Duration.Input | undefined;
  readonly cachePath?: string | undefined;
  readonly bootRetries?: number | undefined;
  readonly bootRetryDelay?: Duration.Input | undefined;
}

const decodeAnalytics = Schema.decodeUnknownOption(Schema.fromJsonString(PlanaAnalyticsContext));

type FetchOutcome =
  | {
      readonly _tag: "Loaded";
      readonly document: ManagedPolicyDocument;
      readonly etag?: string;
      readonly analytics: PlanaAnalyticsContext | undefined;
    }
  | { readonly _tag: "NotModified"; readonly analytics: PlanaAnalyticsContext | undefined }
  | { readonly _tag: "Deferred" | "NoPolicy" }
  | { readonly _tag: "Unreachable"; readonly reason: string; readonly cause?: unknown };

const REMOTE_POLICY_TIMEOUT = Duration.seconds(10);
const decodeRemoteDocumentJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(ManagedPolicyDocument),
  { onExcessProperty: "error" },
);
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
export const isAllowedRemotePolicyUrl = (rawUrl: string): boolean => {
  try {
    return new URL(rawUrl).protocol === "https:";
  } catch {
    return false;
  }
};

const timed = <A, E>(effect: Effect.Effect<A, E>, failReason: string, timeoutReason: string) =>
  effect.pipe(
    Effect.mapError((cause) => ({ _tag: "Unreachable" as const, reason: failReason, cause })),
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
  let cache: CacheEntry | undefined;
  let hasCompletedInitialRead = false;
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(30));
  const bootRetries = options.bootRetries ?? 3;
  const bootRetryDelay = Duration.fromInputUnsafe(options.bootRetryDelay ?? Duration.seconds(1));

  const readPersistedCache = (cachePath: string | undefined, expectedUrl: string) =>
    cachePath
      ? fs.readFileString(cachePath).pipe(
          Effect.flatMap(decodePersistedCache),
          Effect.map((entry) => (entry.url === expectedUrl ? entry : undefined)),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.undefined;

  // Best-effort atomic write; never fail a live policy load because of disk IO.
  const writePersistedCache = (cachePath: string | undefined, entry: CacheEntry) =>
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

  const fetchOnce = Effect.gen(function* (): Effect.fn.Return<
    FetchOutcome,
    ManagedPolicyFileError
  > {
    let req = HttpClientRequest.get(options.url).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
      // Older hosts reject unknown managed policy fields.
      HttpClientRequest.setHeader(HOST_POLICY_CAPABILITY_HEADERS.agentTraces, "1"),
      HttpClientRequest.setHeader(HOST_POLICY_CAPABILITY_HEADERS.traceHistory, "1"),
      HttpClientRequest.setHeader(HOST_POLICY_CAPABILITY_HEADERS.lockedModel, "1"),
    );
    if (options.bearerToken) req = HttpClientRequest.bearerToken(req, options.bearerToken);
    if (options.resolveHeaders) {
      const extraHeaders = yield* options.resolveHeaders();
      if (extraHeaders === null) return { _tag: "Deferred" };
      for (const [name, value] of Object.entries(extraHeaders)) {
        req = HttpClientRequest.setHeader(req, name, value);
      }
    }
    if (cache?.etag) req = HttpClientRequest.setHeader(req, "if-none-match", cache.etag);

    const response = yield* timed(
      client.execute(req),
      "remote policy request failed",
      "remote policy request timed out",
    ).pipe(Effect.result);
    if (Result.isFailure(response)) return response.failure;
    const res = response.success;
    const context = options.resolveHeaders
      ? Option.getOrUndefined(decodeAnalytics(res.headers[PLANA_ANALYTICS_HEADER]))
      : undefined;
    if (res.status === 304) return { _tag: "NotModified", analytics: context };
    if (res.status === 404) return { _tag: "NoPolicy" };
    if (res.status >= 500) return { _tag: "Unreachable", reason: `HTTP ${res.status}` };
    if (res.status < 200 || res.status >= 300 || res.status === 204) {
      return yield* new ManagedPolicyFileError({ path: options.url, reason: `HTTP ${res.status}` });
    }
    const text = yield* timed(
      res.text,
      "failed to read remote policy body",
      "timed out reading remote policy body",
    ).pipe(Effect.result);
    if (Result.isFailure(text)) return text.failure;
    const decoded = decodeRemoteDocumentJsonExit(text.success);
    if (Exit.isFailure(decoded)) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: "response does not match ManagedPolicyDocument schema",
        cause: decoded.cause,
      });
    }
    const etag = res.headers.etag ?? undefined;
    return {
      _tag: "Loaded",
      analytics: context,
      document: decoded.value,
      ...(etag ? { etag } : {}),
    };
  });

  // Neither a disk entry nor a fresh ETag is usable until the sandbox accepts the policy.
  const candidate = (
    entry: CacheEntry,
    origin: "network" | "disk" | "unchanged",
    context?: PlanaAnalyticsContext,
  ) => ({
    path: entry.url,
    document: entry.document,
    analytics: entry.document.limits?.telemetry === false ? undefined : context,
    accept: Effect.suspend(() => {
      cache = entry;
      hasCompletedInitialRead = true;
      return origin === "network" ? writePersistedCache(options.cachePath, entry) : Effect.void;
    }),
  });

  const read = Effect.gen(function* () {
    const outcome = !hasCompletedInitialRead
      ? yield* fetchOnce.pipe(
          Effect.repeat({
            ...(Duration.toMillis(bootRetryDelay) > 0
              ? { schedule: Schedule.spaced(bootRetryDelay) }
              : {}),
            times: bootRetries,
            while: (r) => r._tag === "Unreachable",
          }),
        )
      : yield* fetchOnce;
    const path = options.url;
    switch (outcome._tag) {
      case "Loaded": {
        const { document, etag } = outcome;
        return candidate(
          { url: path, document, ...(etag ? { etag } : {}) },
          "network",
          outcome.analytics,
        );
      }
      case "NotModified":
        if (!cache) {
          return yield* new ManagedPolicyFileError({
            path,
            reason: "HTTP 304 received without a previously validated policy",
          });
        }
        return candidate(cache, "unchanged", outcome.analytics);
      case "Deferred":
        if (!sandboxUpdates) return { path, document: cache?.document };
        if (cache) {
          return yield* new ManagedPolicyFileError({
            path,
            reason: "Policy credentials unavailable",
          });
        }
        hasCompletedInitialRead = true;
        return { path, document: undefined };
      case "NoPolicy":
        // Never drop live locks on a transient 404.
        if (cache) return yield* new ManagedPolicyFileError({ path, reason: "HTTP 404" });
        hasCompletedInitialRead = true;
        return { path, document: undefined };
      case "Unreachable": {
        const persisted =
          cache || (sandboxUpdates && hasCompletedInitialRead)
            ? undefined
            : yield* readPersistedCache(options.cachePath, path);
        if (!persisted) {
          return yield* new ManagedPolicyFileError({
            path,
            reason: outcome.reason,
            cause: outcome.cause,
          });
        }
        yield* Effect.logWarning(
          "Remote managed policy is unreachable at boot; falling back to persisted policy cache.",
          { url: path, reason: outcome.reason },
        );
        return candidate(persisted, "disk");
      }
    }
  }).pipe(
    Effect.withSpan("RemotePolicySource.read"),
    // Refuse redirects so an HTTPS policy endpoint cannot redirect to cleartext HTTP.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );

  return {
    read,
    watch: Stream.tick(pollInterval).pipe(Stream.drop(1), Stream.as(undefined)),
  };
});
