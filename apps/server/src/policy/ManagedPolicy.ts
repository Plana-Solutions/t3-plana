/**
 * ManagedPolicy - administrator policy from a swappable `PolicySource` (OS MDM/file or remote URL).
 * Startup is fail-closed; live reloads keep the last valid policy on transient/validation errors.
 */
import * as NodeModule from "node:module";

import { ManagedPolicyDocument, type ManagedPolicySummary } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { validateManagedClientSettings } from "@t3tools/shared/managedPolicy";
import {
  ManagedPolicyFileError,
  WindowsRegistry,
  layerWindowsRegistry,
  managedPolicyPath,
  readManagedPolicy,
  readManagedPolicyFile,
} from "@t3tools/shared/managedPolicyFile";

import { telemetryChannel } from "../config.ts";
import * as ManagedLimits from "./managedLimits.ts";
import * as ManagedProviders from "./managedProviders.ts";
import * as ManagedSettings from "./managedSettings.ts";

export interface ManagedPolicySnapshot {
  /** Where the policy is read from, whether or not a file exists there. */
  readonly path: string;
  readonly document: ManagedPolicyDocument | undefined;
  readonly settings: ManagedSettings.ManagedSettings;
  readonly providers: ManagedProviders.ManagedProviders;
  /** What clients are told; absent when no policy applies. */
  readonly summary: ManagedPolicySummary | undefined;
}

export interface LoadedPolicySource {
  readonly path: string;
  readonly document: ManagedPolicyDocument | undefined;
}

/**
 * Where `ManagedPolicy` reads its policy document from. The default layer reads OS MDM/files (or
 * polls `T3CODE_POLICY_URL` when configured); callers can swap this layer at the entrypoint.
 */
export class PolicySource extends Context.Service<
  PolicySource,
  {
    readonly read: Effect.Effect<LoadedPolicySource, ManagedPolicyFileError>;
    /** Emits whenever the source may have changed; consumed by `ManagedPolicy.layerFromSource`. */
    readonly watch?: Stream.Stream<void> | undefined;
  }
>()("t3/policy/ManagedPolicy/PolicySource") {}

export class ManagedPolicy extends Context.Service<
  ManagedPolicy,
  ManagedPolicySnapshot & {
    readonly current: Effect.Effect<ManagedPolicySnapshot>;
    readonly changes: Stream.Stream<ManagedPolicySnapshot>;
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ManagedPolicySnapshot>>;
    readonly reload: Effect.Effect<ManagedPolicySnapshot, ManagedPolicyFileError>;
  }
>()("t3/policy/ManagedPolicy") {}

type LimitsSummary = NonNullable<ManagedPolicySummary["limits"]>;

const encodeDocumentJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));
const decodeRemoteDocumentJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(ManagedPolicyDocument),
  { onExcessProperty: "error" },
);

const snapshotSignature = (snapshot: ManagedPolicySnapshot): string =>
  JSON.stringify({ path: snapshot.path, document: snapshot.document ?? null });

/** What `t3 policy show` compares to tell whether a running server loaded the installed policy. */
export const loadedPolicy = Effect.fn("ManagedPolicy.loadedPolicy")(function* (
  policy: Pick<ManagedPolicySnapshot, "path" | "document">,
) {
  if (policy.document === undefined) return null;
  const json = yield* encodeDocumentJson(policy.document).pipe(Effect.orDie);
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(json),
  );
  return {
    source: policy.path,
    organization: policy.document.organization,
    fingerprint: Hex.encode(digest).slice(0, 12),
  };
});

/**
 * The organization whose policy switches `capability` off, or undefined when it is allowed.
 * Only an explicit `false` restricts.
 */
export function deniedBy(
  policy: Pick<ManagedPolicySnapshot, "document">,
  capability: "webhookTasks" | "telemetry" | "previewTunnel" | "worktreeLayoutCommands",
): string | undefined {
  return policy.document?.limits?.[capability] === false ? policy.document.organization : undefined;
}

/** Build a validated policy snapshot from a decoded document; fails when it cannot be enforced. */
const snapshotFromDocument = Effect.fn("ManagedPolicy.snapshotFromDocument")(function* (
  path: string,
  document: ManagedPolicyDocument | undefined,
) {
  if (document === undefined) {
    return {
      path,
      document: undefined,
      settings: ManagedSettings.unmanagedSettings,
      providers: ManagedProviders.unmanagedProviders,
      summary: undefined,
    };
  }
  const maxRuntimeMode = document.limits?.maxRuntimeMode;
  const settings = ManagedSettings.makeManagedSettings(document.settings ?? {}, maxRuntimeMode);
  if (settings._tag === "Invalid") {
    return yield* new ManagedPolicyFileError({ path, reason: settings.reason });
  }
  const clientSettings = validateManagedClientSettings(document.clientSettings ?? {});
  if (clientSettings._tag === "Invalid") {
    return yield* new ManagedPolicyFileError({ path, reason: clientSettings.reason });
  }
  // A ceiling alone also shapes providers: their launch configuration becomes the administrator's.
  const providerLimits = document.limits?.providers;
  const providers =
    providerLimits === undefined && maxRuntimeMode === undefined
      ? undefined
      : ManagedProviders.makeManagedProviders(
          providerLimits ?? {},
          maxRuntimeMode,
          yield* HostProcess.Platform,
        );
  if (providers?._tag === "Invalid") {
    return yield* new ManagedPolicyFileError({ path, reason: providers.reason });
  }
  const lockedInstanceFields = providers?.providers.lockedInstanceFields ?? {};
  const hasClientSettings = Object.keys(clientSettings.entries).length > 0;
  return {
    path,
    document,
    settings: settings.settings,
    providers: providers?.providers ?? ManagedProviders.unmanagedProviders,
    summary: {
      organization: document.organization,
      ...(document.supportUrl === undefined ? {} : { supportUrl: document.supportUrl }),
      lockedSettings: settings.settings.lockedPaths,
      ...(hasClientSettings ? { clientSettings: clientSettings.entries } : {}),
      ...(document.limits === undefined
        ? {}
        : { limits: summarizeLimits(document, lockedInstanceFields) }),
      ...(document.ui === undefined ? {} : { ui: document.ui }),
      ...(document.braintrust === undefined ? {} : { braintrust: document.braintrust }),
    },
  };
});

/** Build a static `ManagedPolicy` service from a decoded document; fails when it cannot be enforced. */
export const fromDocument = Effect.fn("ManagedPolicy.fromDocument")(function* (
  path: string,
  document: ManagedPolicyDocument | undefined,
) {
  const snapshot = yield* snapshotFromDocument(path, document);
  return ManagedPolicy.of({
    ...snapshot,
    current: Effect.succeed(snapshot),
    changes: Stream.empty,
    subscribeChanges: Effect.succeed(Stream.empty),
    reload: Effect.succeed(snapshot),
  });
});

// Copies only what clients may see; other limits can carry values that stay on the server.
function summarizeLimits(
  document: ManagedPolicyDocument,
  lockedInstanceFields: Readonly<Record<string, ReadonlyArray<string>>>,
): LimitsSummary {
  const {
    maxRuntimeMode,
    clients,
    webhookTasks,
    telemetry,
    browserCookieImport,
    previewTunnel,
    worktreeLayoutCommands,
    providers,
    updates,
  } = document.limits ?? {};
  const connect = ManagedLimits.allowsConnect({ document });
  return {
    ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
    ...(clients === undefined ? {} : { clients }),
    ...(connect ? {} : { connect: false }),
    ...(webhookTasks === undefined ? {} : { webhookTasks }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(browserCookieImport === undefined ? {} : { browserCookieImport }),
    ...(previewTunnel === undefined ? {} : { previewTunnel }),
    ...(worktreeLayoutCommands === undefined ? {} : { worktreeLayoutCommands }),
    ...(providers?.allowedDrivers === undefined && Object.keys(lockedInstanceFields).length === 0
      ? {}
      : {
          providers: {
            ...(providers?.allowedDrivers === undefined
              ? {}
              : { allowedDrivers: providers.allowedDrivers }),
            ...(Object.keys(lockedInstanceFields).length === 0 ? {} : { lockedInstanceFields }),
          },
        }),
    ...(updates === undefined
      ? {}
      : {
          updates: {
            mode: updates.mode,
            ...(updates.allowNightly === undefined ? {} : { allowNightly: updates.allowNightly }),
          },
        }),
  };
}

/** Read and validate the policy at `path`; a missing file means no policy. */
export const load = Effect.fn("ManagedPolicy.load")(function* (path: string) {
  return yield* fromDocument(path, yield* readManagedPolicyFile(path));
});

/** Watch a policy file's parent directory for edits, creations, and replacements. */
function makePolicyFileWatch(
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  filePath: string,
): Stream.Stream<void> {
  const resolved = pathService.resolve(filePath);
  const directory = pathService.dirname(resolved);
  const basename = pathService.basename(resolved);
  return Stream.unwrap(
    fs.exists(directory).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map((exists) =>
        exists
          ? fs.watch(directory).pipe(
              Stream.filter(
                (event) =>
                  event.path === basename ||
                  pathService.resolve(directory, event.path) === resolved,
              ),
              Stream.as(undefined),
              Stream.debounce(Duration.millis(150)),
              Stream.ignoreCause({ log: true }),
            )
          : Stream.empty,
      ),
    ),
  );
}

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const makeOsPolicySource = Effect.fn("ManagedPolicy.makeOsPolicySource")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | WindowsRegistry
  >();
  // Source builds may read a policy from elsewhere so it can be tried without root. Release
  // builds never do: any override a user can set is a way around the policy.
  const devPath =
    telemetryChannel === "dev"
      ? yield* Config.option(Config.String("T3CODE_DEV_MANAGED_POLICY_PATH")).pipe(
          Effect.orElseSucceed(() => Option.none<string>()),
        )
      : Option.none<string>();

  const knownDrivers = [
    ...ManagedProviders.knownDriverLabels().map(({ driver }) => driver),
    "grok",
  ];
  const targetFilePath = Option.getOrElse(devPath, () => managedPolicyPath(platform));

  const read = Option.match(devPath, {
    onSome: (filePath) =>
      readManagedPolicyFile(filePath).pipe(
        Effect.map((document): LoadedPolicySource => ({ path: filePath, document })),
      ),
    onNone: () =>
      readManagedPolicy(platform, knownDrivers).pipe(
        Effect.map((found): LoadedPolicySource => ({
          path: found?.source ?? targetFilePath,
          document: found?.document,
        })),
      ),
  }).pipe(Effect.provideContext(services), Effect.withSpan("ManagedPolicy.osSource.read"));

  return PolicySource.of({
    read,
    watch: makePolicyFileWatch(fs, pathService, targetFilePath),
  });
});

export interface RemotePolicySourceOptions {
  readonly url: string;
  readonly bearerToken?: Redacted.Redacted<string> | undefined;
  readonly pollInterval?: Duration.Input | undefined;
}

interface RemotePolicyCacheState {
  readonly etag: string | undefined;
  readonly document: ManagedPolicyDocument | undefined;
  readonly hasValidatedCache: boolean;
}

const REMOTE_POLICY_TIMEOUT = Duration.seconds(10);

// Require HTTPS unconditionally so fork builds stamped with telemetryChannel="dev" never permit cleartext policy transport.
const isAllowedRemotePolicyUrl = (rawUrl: string): boolean => {
  try {
    return new URL(rawUrl).protocol === "https:";
  } catch {
    return false;
  }
};

export const makeRemotePolicySource = Effect.fn("ManagedPolicy.makeRemotePolicySource")(function* (
  options: RemotePolicySourceOptions,
) {
  if (!isAllowedRemotePolicyUrl(options.url)) {
    return yield* new ManagedPolicyFileError({
      path: options.url,
      reason: "remote policy URL must use https://",
    });
  }
  // Refuse redirects so an HTTPS policy endpoint cannot redirect to cleartext HTTP.
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.transform((effect) =>
      Effect.provideService(effect, FetchHttpClient.RequestInit, { redirect: "error" }),
    ),
  );
  const cacheRef = yield* Ref.make<RemotePolicyCacheState>({
    etag: undefined,
    document: undefined,
    hasValidatedCache: false,
  });
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(30));

  const read = Effect.gen(function* () {
    const cache = yield* Ref.get(cacheRef);
    let req = HttpClientRequest.get(options.url).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    const token =
      options.bearerToken === undefined ? undefined : Redacted.value(options.bearerToken);
    if (token !== undefined && token.length > 0) {
      req = HttpClientRequest.bearerToken(req, token);
    }
    if (cache.hasValidatedCache && cache.etag) {
      req = HttpClientRequest.setHeader(req, "if-none-match", cache.etag);
    }

    const maybeResult = yield* Effect.gen(function* () {
      const response = yield* client.execute(req).pipe(
        Effect.mapError(
          (cause) =>
            new ManagedPolicyFileError({
              path: options.url,
              reason: "remote policy request failed",
              cause,
            }),
        ),
      );
      if (response.status === 304) {
        return { _tag: "NotModified" as const };
      }
      if (response.status < 200 || response.status >= 300 || response.status === 204) {
        return yield* new ManagedPolicyFileError({
          path: options.url,
          reason: `HTTP ${response.status}`,
        });
      }
      const text = yield* response.text.pipe(
        Effect.mapError(
          (cause) =>
            new ManagedPolicyFileError({
              path: options.url,
              reason: "failed to read remote policy body",
              cause,
            }),
        ),
      );
      return {
        _tag: "Body" as const,
        etag: response.headers.etag ?? undefined,
        text,
      };
    }).pipe(Effect.timeoutOption(REMOTE_POLICY_TIMEOUT));

    if (Option.isNone(maybeResult)) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: "remote policy request timed out",
      });
    }
    const result = maybeResult.value;
    if (result._tag === "NotModified") {
      if (!cache.hasValidatedCache || cache.document === undefined) {
        return yield* new ManagedPolicyFileError({
          path: options.url,
          reason: "HTTP 304 received without a previously validated policy",
        });
      }
      return { path: options.url, document: cache.document } satisfies LoadedPolicySource;
    }
    const decoded = decodeRemoteDocumentJsonExit(result.text);
    if (Exit.isFailure(decoded)) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: "response does not match ManagedPolicyDocument schema",
        cause: decoded.cause,
      });
    }
    yield* Ref.set(cacheRef, {
      etag: result.etag,
      document: decoded.value,
      hasValidatedCache: true,
    });
    return { path: options.url, document: decoded.value } satisfies LoadedPolicySource;
  }).pipe(Effect.withSpan("ManagedPolicy.remoteSource.read"));

  return PolicySource.of({
    read,
    watch: Stream.tick(pollInterval).pipe(Stream.drop(1), Stream.as(undefined)),
  });
});

const limitsSignature = (document: ManagedPolicyDocument | undefined): string =>
  JSON.stringify(document?.limits ?? null);

/** Build `ManagedPolicy` from any injected `PolicySource` layer with live reload support. */
export const layerFromSource = Layer.effect(
  ManagedPolicy,
  Effect.gen(function* () {
    const source = yield* PolicySource;
    const platform = yield* HostProcess.Platform;

    const loadSnapshot = (path: string, document: ManagedPolicyDocument | undefined) =>
      snapshotFromDocument(path, document).pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );

    const initialRead = yield* source.read;
    const initial = yield* loadSnapshot(initialRead.path, initialRead.document);
    if (initial.summary !== undefined) {
      yield* Effect.logInfo("Managed policy applies.", {
        path: initial.path,
        organization: initial.summary.organization,
        lockedSettings: initial.summary.lockedSettings,
      });
    }

    const snapshotRef = yield* SubscriptionRef.make(initial);
    const reloadSemaphore = yield* Semaphore.make(1);
    const startupLimits = initial.document?.limits;
    const startupLimitsOnly: ManagedPolicyDocument | undefined =
      initial.document?.limits === undefined
        ? undefined
        : {
            schemaVersion: 1,
            organization: initial.document.organization,
            limits: initial.document.limits,
          };
    const startupLimitsSignature = limitsSignature(initial.document);
    const lastWarnedLimitsSignatureRef = yield* Ref.make(startupLimitsSignature);

    // Limits (clients, connect, providers, worktreeLayoutCommands, telemetry) are wired at startup;
    // when limits change, keep startup limits pinned while still applying live settings/UI updates.
    const reload = reloadSemaphore
      .withPermits(1)(
        Effect.gen(function* () {
          const { path, document } = yield* source.read;
          const incomingLimitsSignature = limitsSignature(document);
          const limitsChanged = incomingLimitsSignature !== startupLimitsSignature;
          if (limitsChanged) {
            const alreadyWarned = yield* Ref.modify(lastWarnedLimitsSignatureRef, (lastWarned) => [
              lastWarned === incomingLimitsSignature,
              incomingLimitsSignature,
            ]);
            if (!alreadyWarned) {
              yield* Effect.logWarning(
                "Managed policy limits changed; restart T3 Code to apply updated limits (live settings and UI changes still apply).",
                { path },
              );
            }
          }
          const effectiveDocument = !limitsChanged
            ? document
            : document === undefined
              ? startupLimitsOnly
              : (() => {
                  const { limits: _ignored, ...rest } = document;
                  return startupLimits === undefined ? rest : { ...rest, limits: startupLimits };
                })();
          const next = yield* loadSnapshot(path, effectiveDocument);
          const current = yield* SubscriptionRef.get(snapshotRef);
          if (snapshotSignature(next) === snapshotSignature(current)) {
            return current;
          }
          yield* SubscriptionRef.set(snapshotRef, next);
          return next;
        }),
      )
      .pipe(Effect.withSpan("ManagedPolicy.reload"));

    // Live reload keeps the last valid policy on transient/validation failures instead of crashing.
    const reloadSafely = reload.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Managed policy reload failed; keeping previous policy.", error),
      ),
      Effect.ignore,
    );

    if (source.watch !== undefined) {
      yield* source.watch.pipe(
        Stream.runForEach(() => reloadSafely),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped({ startImmediately: true }),
      );
    }

    return ManagedPolicy.of({
      get path() {
        return SubscriptionRef.getUnsafe(snapshotRef).path;
      },
      get document() {
        return SubscriptionRef.getUnsafe(snapshotRef).document;
      },
      get settings() {
        return SubscriptionRef.getUnsafe(snapshotRef).settings;
      },
      get providers() {
        return SubscriptionRef.getUnsafe(snapshotRef).providers;
      },
      get summary() {
        return SubscriptionRef.getUnsafe(snapshotRef).summary;
      },
      current: SubscriptionRef.get(snapshotRef),
      changes: SubscriptionRef.changes(snapshotRef).pipe(Stream.drop(1)),
      subscribeChanges: Effect.succeed(SubscriptionRef.changes(snapshotRef)),
      reload,
    });
  }),
);

const defaultPolicySourceLayer = Layer.effect(
  PolicySource,
  Effect.gen(function* () {
    const osSource = yield* makeOsPolicySource();
    const remoteUrl = yield* Config.option(Config.String("T3CODE_POLICY_URL")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isNone(remoteUrl) || remoteUrl.value.trim().length === 0) {
      return osSource;
    }
    // OS MDM/file policy always takes precedence over environment variables so users cannot
    // override an administrator-installed machine policy by setting T3CODE_POLICY_URL.
    const existingOs = yield* osSource.read;
    if (existingOs.document !== undefined) {
      yield* Effect.logWarning(
        "Ignoring T3CODE_POLICY_URL because an OS managed policy is installed.",
        { path: existingOs.path },
      );
      return osSource;
    }
    const url = remoteUrl.value.trim();
    const token = yield* Config.option(Config.Redacted("T3CODE_POLICY_TOKEN")).pipe(
      Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
    );
    const pollSeconds = yield* Config.option(
      Config.Number("T3CODE_POLICY_POLL_INTERVAL_SECONDS"),
    ).pipe(Effect.orElseSucceed(() => Option.none<number>()));
    const validatedPollSeconds =
      Option.isSome(pollSeconds) && Number.isFinite(pollSeconds.value)
        ? Math.max(5, pollSeconds.value)
        : 30;
    return yield* makeRemotePolicySource({
      url,
      bearerToken: Option.getOrUndefined(token),
      pollInterval: Duration.seconds(validatedPollSeconds),
    });
  }),
).pipe(
  Layer.provide(
    layerWindowsRegistry(async () => requireForFfi("ffi-rs") as typeof import("ffi-rs")),
  ),
  Layer.provide(FetchHttpClient.layer),
);

export const layer = layerFromSource.pipe(Layer.provide(defaultPolicySourceLayer));

/** A policy for tests; `undefined` means unmanaged. */
export const layerTest = (document?: ManagedPolicyDocument) =>
  Layer.effect(ManagedPolicy, fromDocument("/test/policy.json", document));
