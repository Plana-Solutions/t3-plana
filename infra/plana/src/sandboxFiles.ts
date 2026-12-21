import type * as Cloudflare from "@alchemy.run/cloudflare";
import {
  projectFilesCredentialsPaths,
  type ProjectSlug,
  SandboxBackupCredentials,
} from "@t3tools/contracts/sandbox";
import { SANDBOX_FILES_ROOT, SANDBOX_OUTPUTS_PATH } from "@t3tools/shared/sandboxOutputs";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { optionalNonEmptyString } from "@t3tools/shared/planaOptionalConfig";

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

export interface SandboxFilesConfig {
  readonly url: string;
  readonly token: Redacted.Redacted<string>;
}

export const sandboxFilesConfig = Config.all({
  url: optionalNonEmptyString("PLANA_PROJECT_FILES_URL"),
  token: optionalNonEmptyString("PLANA_PROJECT_FILES_TOKEN"),
}).pipe(
  Config.map((fields): Option.Option<SandboxFilesConfig> =>
    Option.map(Option.all(fields), ({ url, token }) => ({
      url: url.replace(/\/+$/, ""),
      token: Redacted.make(token),
    })),
  ),
);

export const toMountOptions = (
  mount: SandboxFilesMount,
  credentials: SandboxBackupCredentials,
): Cloudflare.R2.MountAnyBucketOptions => ({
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
});

export const renewAtMs = (credentials: SandboxBackupCredentials) =>
  Date.parse(credentials.Expiration) - Duration.toMillis(RENEW_MARGIN);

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
    return yield* HttpClientResponse.schemaBodyJson(SandboxBackupCredentials)(response).pipe(
      Effect.mapError(() => fail("malformed response")),
    );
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
    return current ? Scope.close(current.scope, Exit.void) : Effect.void;
  }).pipe(Effect.uninterruptible);
  yield* Effect.addFinalizer(() => release);

  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    if (!held || now >= held.renewAt) {
      const fetched = yield* deps.fetchCredentials(mount).pipe(Effect.result);
      if (fetched._tag === "Failure") {
        const { denied, detail } = fetched.failure;
        yield* Effect.logWarning("Sandbox files credentials unavailable", {
          mount: mount.path,
          denied,
          detail,
        });
        if (denied || (held && now >= held.expiresAt)) yield* release;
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
            // Existing file handles keep writing to the old mount after the symlink switches.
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
