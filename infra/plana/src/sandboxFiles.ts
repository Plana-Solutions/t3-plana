import type * as Cloudflare from "@alchemy.run/cloudflare";
import { type ProjectSlug, SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { PlatformError } from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** Where the org's files appear in a sandbox. `files/` and `projects/` are read-only. */
export const SANDBOX_FILES_ROOT = "/mnt/plana";

export interface SandboxFilesMount {
  readonly path: string;
  readonly mode: Cloudflare.R2.BucketMountMode;
  /** The policy API route that re-checks the sandbox owner's membership and mints credentials. */
  readonly credentialsPath: string;
}

export const SANDBOX_FILES_MOUNTS: ReadonlyArray<SandboxFilesMount> = [
  {
    path: `${SANDBOX_FILES_ROOT}/files`,
    mode: "read-only",
    credentialsPath: "/v1/project-files/files/r2-credentials",
  },
  {
    path: `${SANDBOX_FILES_ROOT}/outputs`,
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

/** rclone holds its credentials until it exits, so a mount is replaced this long before expiry. */
const RENEW_MARGIN = Duration.minutes(10);
/**
 * Checked against the wall clock rather than slept through: a paused sandbox's timers stop, and
 * its credentials expire anyway.
 */
const TICK = Duration.seconds(30);
export class SandboxFilesCredentialsError extends Schema.TaggedError<SandboxFilesCredentialsError>()(
  "SandboxFilesCredentialsError",
  {
    detail: Schema.String,
    /** The policy API refused the sandbox: its owner left the organization, or its token is void. */
    denied: Schema.Boolean,
  },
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

/** What `MountBucket`'s mount client takes, from the policy API's container-credentials payload. */
export function toMountOptions(
  mount: SandboxFilesMount,
  credentials: SandboxBackupCredentials,
): Cloudflare.R2.MountAnyBucketOptions {
  return {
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
  };
}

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

export interface SandboxFilesDeps {
  readonly mount: (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) => Effect.Effect<string, Cloudflare.R2.MountError | PlatformError, Scope.Scope>;
  readonly fetchCredentials: (
    mount: SandboxFilesMount,
  ) => Effect.Effect<SandboxBackupCredentials, SandboxFilesCredentialsError>;
}

/**
 * Keeps one mount alive for the life of the scope. Credentials are re-fetched before they
 * expire, and each fetch is the policy API's chance to refuse a sandbox whose owner left the
 * organization: a refusal unmounts, and a later fetch that succeeds mounts again.
 */
export const superviseSandboxFilesMount = Effect.fn("SandboxFiles.superviseMount")(function* (
  deps: SandboxFilesDeps,
  mount: SandboxFilesMount,
) {
  let held:
    | { readonly scope: Scope.Closeable; readonly renewAt: number; readonly expiresAt: number }
    | undefined;
  const release = Effect.suspend(() => {
    const current = held;
    held = undefined;
    return current === undefined ? Effect.void : Scope.close(current.scope, Exit.void);
  }).pipe(Effect.uninterruptible);
  yield* Effect.addFinalizer(() => release);

  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    if (held === undefined || now >= held.renewAt) {
      const fetched = yield* deps.fetchCredentials(mount).pipe(Effect.result);
      if (fetched._tag === "Failure") {
        const { denied, detail } = fetched.failure;
        yield* Effect.logWarning("Sandbox files credentials unavailable", {
          mount: mount.path,
          denied,
          detail,
        });
        // A transient failure keeps the mount until its own credentials run out.
        if (denied || (held !== undefined && now >= held.expiresAt)) {
          yield* release;
        }
      } else {
        if (mount.mode === "read-only") yield* release;
        const scope = yield* Scope.make();
        const mounted = yield* deps.mount(toMountOptions(mount, fetched.success)).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
          Effect.result,
        );
        if (mounted._tag === "Failure") {
          if (held && now >= held.expiresAt) yield* release;
          yield* Effect.logWarning("Sandbox files mount failed", {
            mount: mount.path,
            error: mounted.failure._tag,
          });
        } else {
          const previous = held;
          held = {
            scope,
            renewAt: renewAtMs(fetched.success),
            expiresAt: Date.parse(fetched.success.Expiration),
          };
          if (previous) {
            // Existing file handles still write to the old mount. Leave time for large uploads
            // on renewal, but interrupt the wait on shutdown and always close both scopes.
            const drainUntil = Math.min(now + 2 * 60_000, previous.expiresAt, held.renewAt);
            yield* Effect.sleep(Math.max(0, drainUntil - now)).pipe(
              Effect.ensuring(Scope.close(previous.scope, Exit.void)),
            );
          }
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
