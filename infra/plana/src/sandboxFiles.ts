import type * as Cloudflare from "@alchemy.run/cloudflare";
import {
  projectFilesCredentialsPaths,
  type ProjectSlug,
  SandboxBackupCredentials,
} from "@t3tools/contracts/sandbox";
import { SANDBOX_FILES_ROOT, SANDBOX_OUTPUTS_PATH } from "@t3tools/shared/sandboxOutputs";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { PlatformError } from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export interface SandboxFilesMount {
  readonly path: string;
  readonly mode: Cloudflare.R2.BucketMountMode;
  readonly credentialsPath: string;
}

export const SANDBOX_FILES_MOUNTS: ReadonlyArray<SandboxFilesMount> = [
  {
    path: `${SANDBOX_FILES_ROOT}/files`,
    mode: "read-only",
    credentialsPath: projectFilesCredentialsPaths.files,
  },
  {
    path: SANDBOX_OUTPUTS_PATH,
    mode: "read-write",
    credentialsPath: projectFilesCredentialsPaths.outputs,
  },
  {
    path: `${SANDBOX_FILES_ROOT}/projects`,
    mode: "read-only",
    credentialsPath: projectFilesCredentialsPaths.projects,
  },
];

export const projectOutputsMount = (slug: ProjectSlug): SandboxFilesMount => ({
  path: `${SANDBOX_FILES_ROOT}/project-outputs/${slug}`,
  mode: "read-write",
  credentialsPath: projectFilesCredentialsPaths.projectOutputs(slug),
});

const RENEW_MARGIN = Duration.minutes(10);
// Checked against wall clock so paused-sandbox timer freezes still trigger renewal.
const TICK = Duration.seconds(30);

export class SandboxFilesCredentialsError extends Schema.TaggedError<SandboxFilesCredentialsError>()(
  "SandboxFilesCredentialsError",
  { detail: Schema.String, denied: Schema.Boolean },
) {}

const toMountOptions = (
  mount: SandboxFilesMount,
  credentials: SandboxBackupCredentials,
): Cloudflare.R2.MountAnyBucketOptions => ({
  path: mount.path,
  mode: mount.mode,
  // rclone resumes interrupted uploads when the same remote reopens its VFS cache.
  ...(mount.mode === "read-write" ? { cacheDir: `${mount.path}.vfs-cache` } : {}),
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

export const fetchSandboxFilesCredentials = Effect.fn("SandboxFiles.fetchCredentials")(function* (
  httpClient: HttpClient.HttpClient,
  mount: SandboxFilesMount,
) {
  const fail = (detail: string, denied = false) =>
    new SandboxFilesCredentialsError({ detail: `${mount.credentialsPath}: ${detail}`, denied });
  return yield* Effect.gen(function* () {
    const response = yield* httpClient
      .get(mount.credentialsPath)
      .pipe(Effect.mapError(() => fail("credentials request failed")));
    if (response.status === 401 || response.status === 403) {
      return yield* fail(`HTTP ${response.status}`, true);
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(`HTTP ${response.status}`);
    }
    return yield* HttpClientResponse.schemaBodyJson(SandboxBackupCredentials)(response).pipe(
      Effect.mapError(() => fail("malformed response")),
    );
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.catchTags({ TimeoutError: () => Effect.fail(fail("credentials request timed out")) }),
  );
});

export interface SandboxFilesDeps<R = never> {
  readonly mount: (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) => Effect.Effect<string, Cloudflare.R2.MountError | PlatformError, Scope.Scope | R>;
  readonly fetchCredentials: (
    mount: SandboxFilesMount,
  ) => Effect.Effect<SandboxBackupCredentials, SandboxFilesCredentialsError>;
}

export const superviseSandboxFilesMount = Effect.fn("SandboxFiles.superviseMount")(function* <R>(
  deps: SandboxFilesDeps<R>,
  mount: SandboxFilesMount,
) {
  const fetch = deps.fetchCredentials(mount).pipe(
    Effect.tapError(({ denied, detail }) =>
      Effect.logWarning("Sandbox files credentials unavailable", {
        mount: mount.path,
        denied,
        detail,
      }),
    ),
  );
  // Keep the current writer while fetching its replacement. Close its scope before reusing the cache.
  const mounted = Effect.fn("SandboxFiles.mounted")(
    function* (credentials: SandboxBackupCredentials) {
      yield* deps.mount(toMountOptions(mount, credentials));
      const expiresAt = Date.parse(credentials.Expiration);
      const renewAt = expiresAt - Duration.toMillis(RENEW_MARGIN);
      for (;;) {
        yield* Effect.sleep(TICK);
        if ((yield* Clock.currentTimeMillis) < renewAt) continue;
        const next = yield* Effect.result(fetch);
        if (next._tag === "Success") return next.success;
        if (next.failure.denied || (yield* Clock.currentTimeMillis) >= expiresAt) return;
      }
    },
    Effect.scoped,
    Effect.catch((error) =>
      Effect.logWarning("Sandbox files mount failed", { mount: mount.path, error: error._tag }),
    ),
  );

  let credentials: SandboxBackupCredentials | void = undefined;
  for (;;) {
    credentials ??= yield* fetch.pipe(Effect.orElseSucceed(() => undefined));
    if (credentials) credentials = yield* mounted(credentials);
    if (!credentials) yield* Effect.sleep(TICK);
  }
});
