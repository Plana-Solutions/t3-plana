/**
 * RemotePolicySource - HTTPS polling policy source with ETag caching.
 *
 * Before a valid policy has been loaded, outages and 404s read as unmanaged so the server can
 * still boot and keep polling. Once a valid policy has been loaded, outages and mid-run 404s
 * fail the read so `ManagedPolicy.reload` keeps the last valid policy active.
 */
import { ManagedPolicyDocument } from "@t3tools/contracts";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export interface RemotePolicySourceOptions {
  readonly url: string;
  readonly bearerToken?: string | undefined;
  readonly pollInterval?: Duration.Input | undefined;
}

export interface RemotePolicyReadResult {
  readonly path: string;
  readonly document: ManagedPolicyDocument | undefined;
}

const REMOTE_POLICY_TIMEOUT = Duration.seconds(10);

const decodeRemoteDocumentJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(ManagedPolicyDocument),
  { onExcessProperty: "error" },
);

// Require HTTPS unconditionally so fork builds stamped with telemetryChannel="dev" never permit cleartext policy transport.
export const isAllowedRemotePolicyUrl = (rawUrl: string): boolean => {
  try {
    return new URL(rawUrl).protocol === "https:";
  } catch {
    return false;
  }
};

export const makeRemotePolicySource = Effect.fn("RemotePolicySource.make")(function* (
  options: RemotePolicySourceOptions,
) {
  const client = yield* HttpClient.HttpClient;
  let cachedEtag: string | undefined;
  let cachedDocument: ManagedPolicyDocument | undefined;
  let hasValidatedCache = false;
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(30));

  const unavailable = Effect.fn("RemotePolicySource.unavailable")(function* (
    reason: string,
    cause?: unknown,
  ) {
    if (hasValidatedCache) {
      return yield* new ManagedPolicyFileError({ path: options.url, reason, cause });
    }
    yield* Effect.logWarning(
      "Remote managed policy is unavailable; running unmanaged until it answers.",
      { url: options.url, reason },
    );
    return { path: options.url, document: undefined } satisfies RemotePolicyReadResult;
  });

  const read = Effect.gen(function* () {
    let req = HttpClientRequest.get(options.url).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    if (options.bearerToken) {
      req = HttpClientRequest.bearerToken(req, options.bearerToken);
    }
    if (hasValidatedCache && cachedEtag) {
      req = HttpClientRequest.setHeader(req, "if-none-match", cachedEtag);
    }
    const attempt = yield* client
      .execute(req)
      .pipe(Effect.timeoutOption(REMOTE_POLICY_TIMEOUT), Effect.result);
    if (Result.isFailure(attempt)) {
      return yield* unavailable("remote policy request failed", attempt.failure);
    }
    if (Option.isNone(attempt.success)) {
      return yield* unavailable("remote policy request timed out");
    }
    const response = attempt.success.value;
    if (response.status === 304) {
      if (!hasValidatedCache || cachedDocument === undefined) {
        return yield* new ManagedPolicyFileError({
          path: options.url,
          reason: "HTTP 304 received without a previously validated policy",
        });
      }
      return { path: options.url, document: cachedDocument } satisfies RemotePolicyReadResult;
    }
    // Before a policy has been loaded, 404 means the org has no policy yet. After a valid policy
    // has been loaded, treat mid-run 404 as unavailable so active locks/pins are never dropped.
    if (response.status === 404) {
      return yield* unavailable("HTTP 404");
    }
    if (response.status >= 500) {
      return yield* unavailable(`HTTP ${response.status}`);
    }
    if (response.status < 200 || response.status >= 300 || response.status === 204) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: `HTTP ${response.status}`,
      });
    }
    const maybeText = yield* response.text.pipe(
      Effect.timeoutOption(REMOTE_POLICY_TIMEOUT),
      Effect.result,
    );
    if (Result.isFailure(maybeText)) {
      return yield* unavailable("failed to read remote policy body", maybeText.failure);
    }
    if (Option.isNone(maybeText.success)) {
      return yield* unavailable("timed out reading remote policy body");
    }
    const decoded = decodeRemoteDocumentJsonExit(maybeText.success.value);
    if (Exit.isFailure(decoded)) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: "response does not match ManagedPolicyDocument schema",
        cause: decoded.cause,
      });
    }
    cachedEtag = response.headers.etag ?? undefined;
    cachedDocument = decoded.value;
    hasValidatedCache = true;
    return { path: options.url, document: decoded.value } satisfies RemotePolicyReadResult;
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
