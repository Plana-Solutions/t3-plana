import { policyDigest } from "@t3tools/shared/managedPolicyDocument";
/**
 * ManagedPolicy - administrator policy from a swappable `PolicySource` (OS MDM/file or remote URL).
 * Startup is fail-closed; live reloads keep the last valid policy on transient/validation errors.
 */
import * as NodeModule from "node:module";

import {
  type ManagedPolicyDocument,
  type ManagedPolicyLimits,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { SANDBOX_ENROLLMENT_GRANT } from "@t3tools/contracts/sandbox";
import { RELAY_ENROLLMENT_POLICY_PATH, RELAY_HOST_POLICY_PATH } from "@t3tools/contracts/relay";
import { validateManagedClientSettings } from "@t3tools/shared/managedPolicySettings";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ManagedPolicyFileError,
  managedPolicyPath,
  layerWindowsRegistry,
  readManagedPolicy,
  readManagedPolicyFile,
} from "@t3tools/shared/managedPolicyFile";

import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET } from "../cloud/config.ts";
import { relayUrlConfig } from "../cloud/publicConfig.ts";
import { makeReader } from "../auth/ServerSecretStore.ts";
import { deriveServerPaths, ServerConfig, telemetryChannel } from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ManagedLimits from "./managedLimits.ts";
import * as ManagedProviders from "./managedProviders.ts";
import * as ManagedSettings from "./managedSettings.ts";
import { isAllowedRemotePolicyUrl, makeRemotePolicySource } from "./RemotePolicySource.ts";

export interface ManagedPolicySnapshot {
  /** Where the policy is read from, whether or not a file exists there. */
  readonly path: string;
  readonly document: ManagedPolicyDocument | undefined;
  readonly settings: ManagedSettings.ManagedSettings;
  readonly providers: ManagedProviders.ManagedProviders;
  /** What clients are told; absent when no policy applies. */
  readonly summary: ManagedPolicySummary | undefined;
}

interface LoadedPolicySource {
  /** Commit the source cache only once the snapshot is enforceable. */
  readonly accept?: Effect.Effect<void>;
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
    /** Emits whenever the source may have changed; consumed by `ManagedPolicy.watch`. */
    readonly watch?: Stream.Stream<void> | undefined;
  }
>()("t3/policy/ManagedPolicy/PolicySource") {}

export class ManagedPolicy extends Context.Service<
  ManagedPolicy,
  ManagedPolicySnapshot & {
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<ManagedPolicySnapshot>,
      never,
      Scope.Scope
    >;
    readonly reload: Effect.Effect<ManagedPolicySnapshot, ManagedPolicyFileError>;
    /** Start watching `PolicySource.watch` for live reloads; invalid updates keep last known good. */
    readonly watch: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/policy/ManagedPolicy") {}

type LimitsSummary = NonNullable<ManagedPolicySummary["limits"]>;

/** What `t3 policy show` compares to tell whether a running server loaded the installed policy. */
export const loadedPolicy = Effect.fn("ManagedPolicy.loadedPolicy")(function* (
  policy: Pick<ManagedPolicySnapshot, "path" | "document">,
) {
  if (policy.document === undefined) return null;
  const digest = yield* policyDigest(policy.document);
  return {
    source: policy.path,
    organization: policy.document.organization,
    fingerprint: digest.slice(0, 12),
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
  // Remote HTTPS policy overlays may inject server-owned MCP credentials (redacted on client reads).
  const settings = ManagedSettings.makeManagedSettings(document.settings ?? {}, maxRuntimeMode, {
    allowOverlayCredentials: isAllowedRemotePolicyUrl(path),
  });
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
  return {
    path,
    document,
    settings: settings.settings,
    providers: providers?.providers ?? ManagedProviders.unmanagedProviders,
    summary: {
      organization: document.organization,
      ...(document.supportUrl === undefined ? {} : { supportUrl: document.supportUrl }),
      lockedSettings: settings.settings.lockedPaths,
      ...(document.clientSettings === undefined || Object.keys(document.clientSettings).length === 0
        ? {}
        : { clientSettings: document.clientSettings }),
      ...(document.limits === undefined
        ? {}
        : { limits: summarizeLimits(document, lockedInstanceFields) }),
      ...(document.ui === undefined ? {} : { ui: document.ui }),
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
    subscribeChanges: Effect.succeed(Stream.empty),
    reload: Effect.succeed(snapshot),
    watch: Effect.void,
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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
  const windowsRegistryLayer = layerWindowsRegistry(
    async () => requireForFfi("ffi-rs") as typeof import("ffi-rs"),
  );

  const read = Option.match(devPath, {
    onSome: (filePath) =>
      readManagedPolicyFile(filePath).pipe(
        Effect.map((document): LoadedPolicySource => ({ path: filePath, document })),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
    onNone: () =>
      readManagedPolicy(platform, knownDrivers).pipe(
        Effect.map((found): LoadedPolicySource => ({
          path: found?.source ?? targetFilePath,
          document: found?.document,
        })),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(windowsRegistryLayer),
      ),
  });

  return PolicySource.of({
    read,
    watch: makePolicyFileWatch(fs, pathService, targetFilePath),
  });
});

/** Build `ManagedPolicy` from any injected `PolicySource` layer with live reload support. */
export const layerFromSource = Layer.effect(
  ManagedPolicy,
  Effect.gen(function* () {
    const source = yield* PolicySource;
    const platform = yield* HostProcess.Platform;

    const initialRead = yield* source.read;
    const initial = yield* snapshotFromDocument(initialRead.path, initialRead.document);
    if (initialRead.accept) yield* initialRead.accept;
    if (initial.summary !== undefined) {
      yield* Effect.logInfo("Managed policy applies.", {
        path: initial.path,
        organization: initial.summary.organization,
        lockedSettings: initial.summary.lockedSettings,
      });
    }

    const current = yield* SubscriptionRef.make<ManagedPolicySnapshot>(initial);
    // Only the sandbox launcher rechecks update policy before handing off a staged release.
    const sandboxUpdates = (yield* HostProcess.Environment).T3CODE_SANDBOX_UPDATES === "1";
    const liveKeys: ReadonlyArray<keyof ManagedPolicyLimits> = sandboxUpdates
      ? ["providers", "maxRuntimeMode", "updates"]
      : ["providers", "maxRuntimeMode"];
    const startupBootOnlyLimits = Struct.omit(initial.document?.limits ?? {}, liveKeys);
    const startupLimitsOnly: ManagedPolicyDocument | undefined =
      Object.keys(startupBootOnlyLimits).length > 0
        ? {
            schemaVersion: 1,
            organization: initial.document!.organization,
            limits: startupBootOnlyLimits,
          }
        : undefined;
    let lastWarnedBootLimits = startupBootOnlyLimits;
    const reload = SubscriptionRef.modifySomeEffect(
      current,
      Effect.fnUntraced(function* (previous: ManagedPolicySnapshot) {
        const { path, document, accept } = yield* source.read;
        const incomingBootOnlyLimits = Struct.omit(document?.limits ?? {}, liveKeys);
        const bootLimitsChanged = !Equal.equals(incomingBootOnlyLimits, startupBootOnlyLimits);
        if (bootLimitsChanged && !Equal.equals(incomingBootOnlyLimits, lastWarnedBootLimits)) {
          lastWarnedBootLimits = incomingBootOnlyLimits;
          yield* Effect.logWarning(
            "Managed policy startup-only limits changed; restart T3 Code to apply them (settings, UI, providers, and maxRuntimeMode still apply live).",
            { path },
          );
        }
        let effective = startupLimitsOnly;
        if (document) {
          const { limits: incoming = {}, ...rest } = document;
          const limits = { ...startupBootOnlyLimits, ...Struct.pick(incoming, liveKeys) };
          effective = Object.keys(limits).length ? { ...rest, limits } : rest;
        }
        const unchanged = path === previous.path && Equal.equals(effective, previous.document);
        const next = unchanged
          ? previous
          : yield* snapshotFromDocument(path, effective).pipe(
              Effect.provideService(HostProcess.Platform, platform),
            );
        // A new ETag may describe an already validated document.
        if (accept) yield* accept;
        return [next, unchanged ? Option.none() : Option.some(next)] as const;
      }),
    );

    // Live reload keeps the last valid policy on transient/validation failures instead of crashing.
    const reloadSafely = reload.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Managed policy reload failed; keeping previous policy.", error),
      ),
      Effect.ignore,
    );

    const watch: Effect.Effect<void, never, Scope.Scope> =
      source.watch === undefined
        ? Effect.void
        : source.watch.pipe(
            Stream.runForEach(() => reloadSafely),
            Effect.ignoreCause({ log: true }),
            Effect.forkScoped,
            Effect.asVoid,
          );

    return ManagedPolicy.of({
      get path() {
        return SubscriptionRef.getUnsafe(current).path;
      },
      get document() {
        return SubscriptionRef.getUnsafe(current).document;
      },
      get settings() {
        return SubscriptionRef.getUnsafe(current).settings;
      },
      get providers() {
        return SubscriptionRef.getUnsafe(current).providers;
      },
      get summary() {
        return SubscriptionRef.getUnsafe(current).summary;
      },
      // Subscribe before the watcher starts. Only the replayed snapshot predates this subscription.
      subscribeChanges: PubSub.subscribe(current.pubsub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription).pipe(Stream.drop(1))),
      ),
      reload,
      watch,
    });
  }),
);

const envString = (name: string) =>
  Config.String(name).pipe(
    Effect.map((v) => v.trim()),
    Effect.orElseSucceed(() => ""),
  );

const defaultPolicySourceLayer = Layer.effect(
  PolicySource,
  Effect.gen(function* () {
    const osSource = yield* makeOsPolicySource();
    const [explicitUrl, provisionedEnvironmentId] = yield* Effect.all([
      envString("T3CODE_POLICY_URL"),
      envString("T3CODE_ENVIRONMENT_ID"),
    ]);
    // Relay-provisioned sandboxes fetch org policy through the relay with their relay credential.
    const relayUrl =
      !explicitUrl && provisionedEnvironmentId
        ? yield* Config.option(relayUrlConfig).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              () =>
                new ManagedPolicyFileError({
                  path: "T3CODE_RELAY_URL",
                  reason: "Relay policy needs T3CODE_RELAY_URL to be a secure https origin.",
                }),
            ),
          )
        : undefined;
    const useRelayPolicy = relayUrl !== undefined;
    const url = useRelayPolicy ? new URL(RELAY_HOST_POLICY_PATH, relayUrl).href : explicitUrl;
    if (!url) return osSource;
    // OS MDM/file policy always takes precedence over env vars.
    const existingOs = yield* osSource.read;
    if (existingOs.document !== undefined) {
      yield* Effect.logWarning(
        "Ignoring remote policy configuration because an OS managed policy is installed.",
        { path: existingOs.path },
      );
      return osSource;
    }
    if (!isAllowedRemotePolicyUrl(url)) {
      return yield* new ManagedPolicyFileError({
        path: url,
        reason: "remote policy URL must use https://",
      });
    }
    const pathService = yield* Path.Path;
    const configured = yield* Effect.serviceOption(ServerConfig);
    const { secretsDir } = Option.isSome(configured)
      ? configured.value
      : yield* deriveServerPaths(yield* resolveBaseDir(yield* envString("T3CODE_HOME")), undefined);
    const bearerToken = useRelayPolicy
      ? (yield* makeReader(secretsDir)).get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET).pipe(
          Effect.map((bytes) => {
            const token = Option.isSome(bytes) ? new TextDecoder().decode(bytes.value).trim() : "";
            return token ? Redacted.make(token) : null;
          }),
          Effect.orElseSucceed(() => null),
        )
      : Effect.succeed(
          yield* envString("T3CODE_POLICY_TOKEN").pipe(
            Effect.map((token) => (token ? Redacted.make(token) : undefined)),
          ),
        );
    const enrollment =
      relayUrl && provisionedEnvironmentId
        ? yield* makeRemotePolicySource({
            url: new URL(
              `${RELAY_ENROLLMENT_POLICY_PATH}/${encodeURIComponent(provisionedEnvironmentId)}`,
              relayUrl,
            ).href,
            bearerToken: (yield* FileSystem.FileSystem)
              .readFileString(SANDBOX_ENROLLMENT_GRANT)
              .pipe(
                Effect.map((value) => (value.trim() ? Redacted.make(value.trim()) : null)),
                Effect.orElseSucceed(() => null),
              ),
            bootRetries: 0,
          })
        : undefined;
    return yield* makeRemotePolicySource({
      url,
      ...(enrollment
        ? { enrollment: enrollment.read.pipe(Effect.map((result) => result.document)) }
        : {}),
      bearerToken,
      cachePath: pathService.join(secretsDir, "managed-policy-cache.json"),
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

export const layer = layerFromSource.pipe(Layer.provide(defaultPolicySourceLayer));

/** A policy for tests; `undefined` means unmanaged. */
export const layerTest = (document?: ManagedPolicyDocument) =>
  Layer.effect(ManagedPolicy, fromDocument("/test/policy.json", document));
