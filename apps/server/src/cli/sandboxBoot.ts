// @effect-diagnostics nodeBuiltinImport:off - Process supervisor manages child signals and files directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SANDBOX_BOOT_STATUS_PATH,
  SandboxBackupCredentials,
  SandboxBootPhase,
  type SandboxBootFailureReason,
} from "@t3tools/contracts/sandbox";
import { reserveOutputs, SANDBOX_OUTPUTS_PATH } from "@t3tools/shared/sandboxOutputs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ScopedRef from "effect/ScopedRef";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import { pinnedRuntimePaths } from "../cloud/pinnedRuntime.ts";
import { SERVICE_LAUNCHER_PROTOCOL, SERVICE_STATE_FILE } from "../cloud/serviceProtocol.ts";
import {
  Launcher,
  readServiceEnvironment,
  readServiceState,
  writeServiceState,
} from "../serviceLauncher.ts";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";
import {
  createSandboxBackupSyncState,
  restoreSandboxFiles,
  syncSandboxFiles,
} from "./sandboxBackupSync.ts";

const encodeBootPhase = Schema.encodeSync(Schema.fromJsonString(SandboxBootPhase));
export type SandboxBackupTarget = SandboxBackupCredentials;

export class SandboxBootStepError extends Schema.TaggedError<SandboxBootStepError>()(
  "SandboxBootStepError",
  {
    reason: Schema.Literals([
      "backup_credentials_failed",
      "backup_restore_failed",
      "server_crashed",
    ]),
    detail: Schema.String,
  },
) {}

export interface SandboxBootConfig {
  readonly stateDir: string;
  readonly statusPath: string;
  readonly serverArgs: ReadonlyArray<string>;
  readonly serverPort: number;
  readonly backupToken: string | undefined;
  readonly backupCredentialsUrl: string | undefined;
  readonly filesCommand?: string | undefined;
}

type CommandSpec = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly launcher?: {
    readonly home: string;
    readonly setDatabaseReplication: (enabled: boolean) => Promise<void>;
  };
};
type LongLivedHandle = {
  readonly stop: Effect.Effect<void>;
  readonly exited: Effect.Effect<number>;
};

export interface SandboxBootDeps {
  readonly dbExists: (dbPath: string) => Effect.Effect<boolean>;
  readonly writeStatus: (statusPath: string, phase: SandboxBootPhase) => Effect.Effect<void>;
  readonly fetchBackupTarget: (
    url: string,
    token: string,
  ) => Effect.Effect<SandboxBackupTarget, SandboxBootStepError>;
  readonly restoreFiles: (
    stateDir: string,
    target: SandboxBackupTarget,
  ) => Effect.Effect<void, SandboxBootStepError>;
  readonly syncFiles: (
    stateDir: string,
    target: SandboxBackupTarget,
  ) => Effect.Effect<void, SandboxBootStepError>;
  readonly runCommand: (input: CommandSpec) => Effect.Effect<void, SandboxBootStepError>;
  readonly probeServerReady: (port: number) => Effect.Effect<boolean>;
  readonly startLongLived: (
    input: CommandSpec,
  ) => Effect.Effect<LongLivedHandle, SandboxBootStepError>;
  readonly awaitShutdownSignal: Effect.Effect<void>;
}

const CREDENTIALS_REFRESH_MARGIN_MS = 5 * 60_000;
const SERVER_READY_TIMEOUT = Duration.seconds(30);

const r2Env = (config: SandboxBootConfig): Readonly<Record<string, string>> => ({
  AWS_CONTAINER_CREDENTIALS_FULL_URI: config.backupCredentialsUrl ?? "",
  AWS_CONTAINER_AUTHORIZATION_TOKEN: config.backupToken ?? "",
  AWS_EC2_METADATA_DISABLED: "true",
});

const replicaUrl = (target: SandboxBackupTarget) =>
  `s3://${target.Bucket}/${target.Prefix}statev2.sqlite?endpoint=${target.Endpoint}&region=auto`;

const isCredentialsNearExpiry = (target: SandboxBackupTarget, nowMs: number) => {
  const expiresMs = Date.parse(target.Expiration);
  return !Number.isFinite(expiresMs) || expiresMs - nowMs <= CREDENTIALS_REFRESH_MARGIN_MS;
};

export const runSandboxBoot = Effect.fn("SandboxBoot.run")(function* (
  config: SandboxBootConfig,
  deps: SandboxBootDeps,
) {
  const dbPath = NodePath.join(config.stateDir, "statev2.sqlite");
  const reportPhase = (
    phase:
      | { readonly phase: "restoring" | "starting" | "serving" }
      | {
          readonly phase: "failed";
          readonly reason: SandboxBootFailureReason;
          readonly detail?: string;
        },
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((updatedAtMs) =>
        deps.writeStatus(config.statusPath, { ...phase, updatedAtMs }),
      ),
    );
  const waitReady = deps
    .probeServerReady(config.serverPort)
    .pipe(
      Effect.repeat({ schedule: Schedule.spaced("250 millis"), until: (ready) => ready }),
      Effect.timeoutOption(SERVER_READY_TIMEOUT),
    );

  const fetchTarget =
    config.backupToken?.trim() && config.backupCredentialsUrl?.trim()
      ? deps.fetchBackupTarget(config.backupCredentialsUrl, config.backupToken)
      : undefined;
  const needsRestore = fetchTarget && !(yield* deps.dbExists(dbPath));

  let backupTarget: SandboxBackupTarget | undefined;
  if (fetchTarget && needsRestore) {
    yield* reportPhase({ phase: "restoring" });
    const fetchResult = yield* fetchTarget.pipe(
      Effect.tapError(() => reportPhase({ phase: "restoring" })),
      Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 4 }),
      Effect.result,
    );
    if (fetchResult._tag === "Success") {
      backupTarget = fetchResult.success;
    } else {
      yield* reportPhase({
        phase: "failed",
        reason: "backup_credentials_failed",
        detail: fetchResult.failure.detail,
      });
      return yield* fetchResult.failure;
    }
  }

  if (needsRestore && backupTarget) {
    const target = backupTarget;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* reportPhase({ phase: "restoring" });
        yield* Effect.sleep("15 seconds").pipe(
          Effect.andThen(reportPhase({ phase: "restoring" })),
          Effect.forever,
          Effect.forkScoped,
        );
        // Restore files before the database: `statev2.sqlite` marks a complete restore for
        // subsequent boots, so publishing it first would let sync delete unrestored R2 files.
        yield* deps.restoreFiles(config.stateDir, target);
        yield* deps.runCommand({
          command: "litestream",
          args: [
            "restore",
            "-if-db-not-exists",
            "-if-replica-exists",
            "-o",
            dbPath,
            replicaUrl(target),
          ],
          env: r2Env(config),
        });
      }),
    ).pipe(
      Effect.retry({ schedule: Schedule.spaced("3 seconds"), times: 3 }),
      Effect.tapError((error) =>
        reportPhase({ phase: "failed", reason: "backup_restore_failed", detail: error.detail }),
      ),
    );
  }

  yield* reportPhase({ phase: "starting" });

  const start = (spec: CommandSpec) =>
    Effect.acquireRelease(deps.startLongLived(spec), (handle) => handle.stop);

  const supervise = Effect.fn("SandboxBoot.supervise")(function* (
    spec: CommandSpec,
    delay: Duration.Input,
  ) {
    const launch = start(spec);
    const process = yield* ScopedRef.fromAcquire(launch);
    yield* Effect.gen(function* () {
      const exitCode = yield* (yield* ScopedRef.get(process)).exited;
      yield* Effect.logWarning(`${spec.command} exited; restarting.`, { exitCode });
      yield* Effect.sleep(delay);
      yield* ScopedRef.set(process, launch);
    }).pipe(Effect.forever, Effect.forkScoped);
  });

  const managed = config.serverArgs.length === 0;
  const replicaTarget = yield* Deferred.make<SandboxBackupTarget>();
  const replicate = (target: SandboxBackupTarget) =>
    supervise(
      {
        command: "litestream",
        args: ["replicate", dbPath, replicaUrl(target)],
        env: r2Env(config),
      },
      "2 seconds",
    );

  const startBackups = Effect.fn("SandboxBoot.startBackups")(function* (
    initial: SandboxBackupTarget,
    refresh: Effect.Effect<SandboxBackupTarget, SandboxBootStepError>,
  ) {
    if (managed) yield* Deferred.succeed(replicaTarget, initial);
    else yield* replicate(initial);
    let target = initial;
    const sync = Effect.gen(function* () {
      if (isCredentialsNearExpiry(target, yield* Clock.currentTimeMillis)) {
        target = yield* refresh.pipe(Effect.orElseSucceed(() => target));
      }
      yield* deps
        .syncFiles(config.stateDir, target)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Periodic R2 file sync failed.", { detail: error.detail }),
          ),
        );
    });
    yield* Effect.addFinalizer(() => sync);
    yield* Effect.sleep("60 seconds").pipe(Effect.andThen(sync), Effect.forever, Effect.forkScoped);
  });

  let booted = false;
  const serve = Effect.scoped(
    Effect.gen(function* () {
      // Each launcher starts with replication stopped, including recovery of a pending trial.
      const replica = yield* ScopedRef.make(() => false);
      const enable = Deferred.await(replicaTarget).pipe(
        Effect.flatMap(replicate),
        Effect.forkScoped,
        Effect.as(true),
      );
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const setDatabaseReplication = async (enabled: boolean) => {
        if (!fetchTarget || (await runPromise(ScopedRef.get(replica))) === enabled) return;
        await runPromise(ScopedRef.set(replica, enabled ? enable : Effect.succeed(false)));
      };
      const home = NodePath.dirname(config.stateDir);
      const server = yield* start({
        command: "t3",
        args: config.serverArgs,
        ...(managed ? { launcher: { home, setDatabaseReplication } } : {}),
        env: {
          T3CODE_RESTRICT_THREAD_DETAILS: "1",
          ...(managed ? { T3CODE_SANDBOX_UPDATES: "1" } : {}),
          T3CODE_HOME: home,
        },
      });
      const first = yield* Effect.raceFirst(waitReady, server.exited);
      if (typeof first === "number") {
        if (booted) return first;
        return yield* new SandboxBootStepError({
          reason: "server_crashed",
          detail: `t3 exited with code ${first} before serving`,
        });
      }
      booted = true;
      if (Option.isSome(first)) yield* reportPhase({ phase: "serving" });
      return yield* server.exited;
    }),
  );

  yield* Effect.scoped(
    Effect.gen(function* () {
      if (config.filesCommand)
        yield* supervise({ command: config.filesCommand, args: [] }, "5 seconds");
      if (fetchTarget) {
        // Keep the mounts available for the final file sync even if credentials arrive late.
        const backups = yield* Scope.fork(yield* Effect.scope);
        const begin = (target: SandboxBackupTarget) =>
          startBackups(target, fetchTarget).pipe(Scope.provide(backups));
        if (backupTarget) {
          yield* begin(backupTarget);
        } else {
          // Existing database boots t3 immediately; acquire backup credentials in the background.
          const pending = yield* fetchTarget.pipe(
            Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 4 }),
            Effect.catch((error) =>
              Effect.logWarning(
                "Backup credentials unavailable on boot; continuing with existing database without backups.",
                { detail: error.detail },
              ).pipe(
                Effect.andThen(
                  Effect.sleep("30 seconds").pipe(
                    Effect.andThen(fetchTarget),
                    Effect.retry(Schedule.forever),
                    Effect.tap(() =>
                      Effect.logInfo(
                        "Backup credentials recovered; starting Litestream and file sync.",
                      ),
                    ),
                  ),
                ),
              ),
            ),
            Effect.flatMap(begin),
            Effect.forkScoped,
          );
          // Give an in-flight credential request time to register the final sync before teardown.
          yield* Effect.addFinalizer(() =>
            Fiber.await(pending).pipe(
              Effect.interruptible,
              Effect.timeoutOption("5 seconds"),
              Effect.asVoid,
            ),
          );
        }
      }
      const run = Effect.gen(function* () {
        const exitCode = yield* serve.pipe(
          Effect.retry({ schedule: Schedule.spaced("3 seconds"), times: 3 }),
          Effect.tapError((error) =>
            reportPhase({ phase: "failed", reason: error.reason, detail: error.detail }),
          ),
        );
        yield* Effect.logWarning("t3 server exited; restarting.", { exitCode });
        yield* reportPhase({ phase: "starting" });
        yield* Effect.sleep("2 seconds");
      });
      yield* Effect.raceFirst(Effect.forever(run), deps.awaitShutdownSignal);
    }),
  );
});

const decodeBackupTarget = HttpClientResponse.schemaBodyJson(SandboxBackupCredentials);

function makeLiveDeps(httpClient: HttpClient.HttpClient): SandboxBootDeps {
  const syncState = createSandboxBackupSyncState();
  const spawn = ({ command, args, env }: CommandSpec) =>
    NodeChildProcess.spawn(command, [...args], {
      env: env ? { ...process.env, ...env } : process.env,
      stdio: "inherit",
    });
  const mapSyncError = (e: { readonly detail: string }) =>
    new SandboxBootStepError({ reason: "backup_restore_failed", detail: e.detail });

  return {
    dbExists: (dbPath) => Effect.sync(() => NodeFS.existsSync(dbPath)),
    writeStatus: (statusPath, phase) =>
      Effect.sync(() => {
        const tmpPath = `${statusPath}.tmp.${process.pid}`;
        NodeFS.writeFileSync(tmpPath, `${encodeBootPhase(phase)}\n`, { mode: 0o644 });
        NodeFS.renameSync(tmpPath, statusPath);
      }),
    fetchBackupTarget: Effect.fn("SandboxBoot.fetchBackupTarget")(function* (url, token) {
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("authorization", token),
      );
      return yield* httpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(decodeBackupTarget),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (error) =>
            new SandboxBootStepError({
              reason: "backup_credentials_failed",
              detail: Cause.isTimeoutError(error)
                ? "backup credentials request timed out"
                : `backup credentials request failed (${error._tag})`,
            }),
        ),
      );
    }),
    restoreFiles: (stateDir, credentials) =>
      restoreSandboxFiles({ stateDir, credentials, httpClient, syncState }).pipe(
        Effect.mapError(mapSyncError),
      ),
    syncFiles: (stateDir, credentials) =>
      syncSandboxFiles({ stateDir, credentials, httpClient, syncState }).pipe(
        Effect.mapError(mapSyncError),
      ),
    runCommand: Effect.fn("SandboxBoot.restore")(function* ({ command, args, env }) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fail = (detail: string) =>
        new SandboxBootStepError({ reason: "backup_restore_failed", detail });
      const code = yield* spawner
        .exitCode(
          ChildProcess.make(command, args, {
            env,
            extendEnv: true,
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
            forceKillAfter: "5 seconds",
          }),
        )
        .pipe(
          Effect.timeout("10 minutes"),
          Effect.mapError((error) =>
            fail(
              error._tag === "TimeoutError"
                ? command + " restore timed out after 10 minutes"
                : error.message,
            ),
          ),
        );
      if (Number(code) !== 0) return yield* fail(command + " exited with code " + code);
    }, Effect.provide(NodeServices.layer)),
    probeServerReady: (port) =>
      httpClient
        .execute(HttpClientRequest.get(`http://127.0.0.1:${port}/.well-known/t3/environment`))
        .pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.map((r) => Option.isSome(r) && r.value.status >= 200 && r.value.status < 300),
          Effect.orElseSucceed(() => false),
        ),
    startLongLived: (spec) => {
      if (spec.launcher) {
        const { home, setDatabaseReplication } = spec.launcher;
        return Effect.tryPromise({
          try: async () => {
            const state = await readServiceState(
              NodePath.join(home, "runtime", SERVICE_STATE_FILE),
            );
            const environment = await readServiceEnvironment(home, { ...process.env, ...spec.env });
            const launcher = new Launcher(home, state, { environment, setDatabaseReplication });
            const result = launcher.run().then(
              () => 0,
              () => {
                process.stderr.write("t3 sandbox-boot: service launcher failed.\n");
                return 1;
              },
            );
            return {
              exited: Effect.promise(() => result),
              stop: Effect.promise(() => launcher.stop("SIGTERM")),
            };
          },
          catch: () =>
            new SandboxBootStepError({
              reason: "server_crashed",
              detail: "Cannot start service launcher",
            }),
        });
      }
      return Effect.sync(() => {
        const exitedDeferred = Deferred.makeUnsafe<number>();
        // Alchemy serializes three uninterruptible mount acquisitions (30s readiness each)
        // and their unmount retries. During renewal both output writers also need to drain.
        const stopTimeout = spec.command === "plana-sandbox-files" ? "5 minutes" : "10 seconds";
        const child = spawn(spec);
        child.once("exit", (code) => Deferred.doneUnsafe(exitedDeferred, Exit.succeed(code ?? 0)));
        child.on("error", () => {
          // A failed spawn has no exit event. A failed signal does not mean the child exited.
          if (child.pid === undefined) Deferred.doneUnsafe(exitedDeferred, Exit.succeed(1));
        });
        const exited = Deferred.await(exitedDeferred);
        return {
          exited,
          stop: Effect.gen(function* () {
            if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
              return;
            child.kill("SIGTERM");
            const graceful = yield* exited.pipe(Effect.timeoutOption(stopTimeout));
            if (Option.isNone(graceful)) {
              child.kill("SIGKILL");
              yield* exited;
            }
          }),
        };
      });
    },
    awaitShutdownSignal: Effect.callback<void>((resume) => {
      const onSignal = () => resume(Effect.void);
      process.once("SIGTERM", onSignal);
      process.once("SIGINT", onSignal);
      return Effect.sync(() => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      });
    }),
  };
}

// Seed only a new home. After that the launcher owns selection, including pending trials.
const seedSandboxRuntime = Effect.fn("SandboxBoot.seedRuntime")(function* (
  home: string,
  executable: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(path.join(home, "runtime", SERVICE_STATE_FILE))) return;
  const paths = pinnedRuntimePaths(path, home, packageJson.version, "linux");
  yield* fs.makeDirectory(paths.versionDir, { recursive: true });
  if (!(yield* fs.exists(paths.entryPath))) {
    yield* fs.symlink(yield* fs.realPath(executable), paths.entryPath);
  }
  yield* fs.writeFileString(paths.sentinelPath, packageJson.version);
  yield* Effect.promise(() =>
    writeServiceState(path.join(home, "runtime", SERVICE_STATE_FILE), {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: packageJson.version,
    }),
  );
});

export async function runSandboxBootCli(args: ReadonlyArray<string>): Promise<void> {
  const home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  const port = Number(process.env.T3CODE_PORT ?? 3773);
  // Explicit CLI flags belong to foreground invocations. Daytona configures the service via env.
  if (args.length === 0) {
    await Effect.runPromise(
      seedSandboxRuntime(home, process.argv[1]!).pipe(Effect.provide(NodeServices.layer)),
    );
  }
  const config: SandboxBootConfig = {
    stateDir: NodePath.join(home, "userdata"),
    statusPath: SANDBOX_BOOT_STATUS_PATH,
    serverArgs: args,
    serverPort: Number.isInteger(port) && port > 0 ? port : 3773,
    backupToken: process.env.PLANA_BACKUP_TOKEN,
    backupCredentialsUrl: process.env.PLANA_BACKUP_CREDENTIALS_URL,
    filesCommand:
      process.env.PLANA_PROJECT_FILES_URL?.trim() && process.env.PLANA_PROJECT_FILES_TOKEN?.trim()
        ? "plana-sandbox-files"
        : undefined,
  };
  if (config.filesCommand) {
    await Effect.runPromise(
      reserveOutputs(SANDBOX_OUTPUTS_PATH).pipe(Effect.provide(NodeServices.layer)),
    );
  }
  await Effect.runPromise(
    HttpClient.HttpClient.pipe(
      Effect.flatMap((httpClient) => runSandboxBoot(config, makeLiveDeps(httpClient))),
      Effect.provide(FetchHttpClient.layer),
      Effect.catch((error) =>
        Effect.sync(() => {
          process.stderr.write(`t3 sandbox-boot failed (${error.reason}): ${error.detail}\n`);
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
