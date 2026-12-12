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
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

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

  const backupsEnabled =
    Boolean(config.backupToken?.trim()) && Boolean(config.backupCredentialsUrl?.trim());
  const needsRestore = backupsEnabled && !(yield* deps.dbExists(dbPath));

  let backupTarget: SandboxBackupTarget | undefined;
  if (backupsEnabled) {
    if (needsRestore) yield* reportPhase({ phase: "restoring" });
    const fetchResult = yield* deps
      .fetchBackupTarget(config.backupCredentialsUrl!, config.backupToken!)
      .pipe(
        Effect.tapError(() => (needsRestore ? reportPhase({ phase: "restoring" }) : Effect.void)),
        Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 4 }),
        Effect.result,
      );
    if (fetchResult._tag === "Success") {
      backupTarget = fetchResult.success;
    } else if (needsRestore) {
      yield* reportPhase({
        phase: "failed",
        reason: "backup_credentials_failed",
        detail: fetchResult.failure.detail,
      });
      return yield* fetchResult.failure;
    } else {
      yield* Effect.logWarning(
        "Backup credentials unavailable on boot; continuing with existing database without backups.",
        { detail: fetchResult.failure.detail },
      );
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

  yield* Effect.scoped(
    Effect.gen(function* () {
      let shuttingDown = false;
      let activeBackupTarget = backupTarget;
      let currentLitestream: LongLivedHandle | undefined;
      let currentServer: LongLivedHandle | undefined;

      const syncFiles = Effect.gen(function* () {
        let target = activeBackupTarget;
        if (!target) return;
        const nowMs = yield* Clock.currentTimeMillis;
        if (
          isCredentialsNearExpiry(target, nowMs) &&
          config.backupCredentialsUrl &&
          config.backupToken
        ) {
          const refreshed = yield* deps
            .fetchBackupTarget(config.backupCredentialsUrl, config.backupToken)
            .pipe(Effect.option);
          if (Option.isSome(refreshed)) activeBackupTarget = target = refreshed.value;
        }
        yield* deps
          .syncFiles(config.stateDir, target)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Periodic R2 file sync failed.", { detail: error.detail }),
            ),
          );
      });

      const supervise = Effect.fn("SandboxBoot.supervise")(function* (
        label: string,
        delay: Duration.Input,
        start: Effect.Effect<LongLivedHandle, SandboxBootStepError>,
        initial: LongLivedHandle,
        onHandle: (handle: LongLivedHandle) => void,
        onRestart?: () => Effect.Effect<void>,
      ) {
        let handle = initial;
        for (;;) {
          const exitCode = yield* handle.exited;
          if (shuttingDown) break;
          yield* Effect.logWarning(`${label} exited; restarting.`, { exitCode });
          if (onRestart) yield* onRestart();
          yield* Effect.sleep(delay);
          if (shuttingDown) break;
          handle = yield* start;
          onHandle(handle);
        }
      });

      const stopOnExit = (getHandle: () => LongLivedHandle | undefined, markShutdown = false) =>
        Effect.addFinalizer(() =>
          Effect.suspend(() => {
            if (markShutdown) shuttingDown = true;
            return getHandle()?.stop.pipe(Effect.ignore) ?? Effect.void;
          }),
        );

      // Registered first so mounts outlive t3 and its final file sync.
      if (config.filesCommand) {
        const startFiles = deps.startLongLived({ command: config.filesCommand, args: [] });
        let currentFiles = yield* startFiles;
        yield* stopOnExit(() => currentFiles);
        yield* supervise(
          "Organization files mounts",
          "5 seconds",
          startFiles,
          currentFiles,
          (h) => {
            currentFiles = h;
          },
        ).pipe(Effect.ignoreCause, Effect.forkScoped);
      }

      const startBackupLoops = Effect.fn("SandboxBoot.startBackupLoops")(function* (
        target: SandboxBackupTarget,
      ) {
        activeBackupTarget = target;
        const startLitestream = deps.startLongLived({
          command: "litestream",
          args: ["replicate", dbPath, replicaUrl(target)],
          env: r2Env(config),
        });
        currentLitestream = yield* startLitestream;
        yield* supervise(
          "Litestream replication",
          "2 seconds",
          startLitestream,
          currentLitestream,
          (h) => {
            currentLitestream = h;
          },
        ).pipe(Effect.ignoreCause, Effect.forkScoped);
        yield* Effect.sleep("60 seconds").pipe(
          Effect.andThen(syncFiles),
          Effect.forever,
          Effect.forkScoped,
        );
      });

      // LIFO shutdown order: 1. stop t3 -> 2. sync files -> 3. stop Litestream.
      if (backupsEnabled) {
        yield* stopOnExit(() => currentLitestream, true);
        yield* Effect.addFinalizer(() => syncFiles.pipe(Effect.ignore));
        if (backupTarget) {
          yield* startBackupLoops(backupTarget);
        } else {
          yield* Effect.gen(function* () {
            for (;;) {
              yield* Effect.sleep("30 seconds");
              if (shuttingDown) break;
              const recovered = yield* deps
                .fetchBackupTarget(config.backupCredentialsUrl!, config.backupToken!)
                .pipe(Effect.option);
              if (Option.isSome(recovered) && !shuttingDown) {
                yield* Effect.logInfo(
                  "Backup credentials recovered; starting Litestream and file sync.",
                );
                yield* startBackupLoops(recovered.value);
                break;
              }
            }
          }).pipe(Effect.ignoreCause, Effect.forkScoped);
        }
      }

      yield* stopOnExit(() => currentServer, true);
      const startServer = deps.startLongLived({ command: "t3", args: config.serverArgs });
      const initialServer = yield* Effect.gen(function* () {
        const handle = yield* startServer;
        currentServer = handle;
        const ready = yield* waitReady.pipe(
          Effect.raceFirst(
            handle.exited.pipe(
              Effect.flatMap((code) =>
                Effect.fail(
                  new SandboxBootStepError({
                    reason: "server_crashed",
                    detail: `t3 exited with code ${code} before serving`,
                  }),
                ),
              ),
            ),
          ),
        );
        if (Option.isSome(ready)) yield* reportPhase({ phase: "serving" });
        return handle;
      }).pipe(
        Effect.retry({ schedule: Schedule.spaced("3 seconds"), times: 3 }),
        Effect.tapError((error) =>
          reportPhase({ phase: "failed", reason: error.reason, detail: error.detail }),
        ),
      );

      const superviseServer = supervise(
        "t3 server",
        "2 seconds",
        startServer.pipe(
          Effect.tap((handle) => {
            currentServer = handle;
            return waitReady.pipe(
              Effect.flatMap((r) =>
                Option.isSome(r) ? reportPhase({ phase: "serving" }) : Effect.void,
              ),
            );
          }),
        ),
        initialServer,
        (h) => {
          currentServer = h;
        },
        () => reportPhase({ phase: "starting" }),
      );

      yield* Effect.raceFirst(deps.awaitShutdownSignal, superviseServer);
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
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () =>
            Effect.fail(
              new SandboxBootStepError({
                reason: "backup_credentials_failed",
                detail: "backup credentials request timed out",
              }),
            ),
        }),
        Effect.mapError((error) =>
          error._tag === "SandboxBootStepError"
            ? error
            : new SandboxBootStepError({
                reason: "backup_credentials_failed",
                detail: String(error),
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
    runCommand: (spec) =>
      Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(spec);
            child.once("error", reject);
            child.once("exit", (code) =>
              code === 0
                ? resolve()
                : reject(new Error(`${spec.command} exited with code ${code ?? -1}`)),
            );
          }),
        catch: (error) =>
          new SandboxBootStepError({
            reason: "backup_restore_failed",
            detail: error instanceof Error ? error.message : String(error),
          }),
      }),
    probeServerReady: (port) =>
      httpClient
        .execute(HttpClientRequest.get(`http://127.0.0.1:${port}/.well-known/t3/environment`))
        .pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.map((r) => Option.isSome(r) && r.value.status >= 200 && r.value.status < 300),
          Effect.orElseSucceed(() => false),
        ),
    startLongLived: (spec) =>
      Effect.sync(() => {
        const exitedDeferred = Deferred.makeUnsafe<number>();
        const stopTimeout = spec.command === "plana-sandbox-files" ? "20 seconds" : "10 seconds";
        const child = spawn(spec);
        child.once("exit", (code) => Deferred.doneUnsafe(exitedDeferred, Exit.succeed(code ?? 0)));
        child.once("error", () => Deferred.doneUnsafe(exitedDeferred, Exit.succeed(1)));
        return {
          exited: Deferred.await(exitedDeferred),
          stop: Effect.sync(() => {
            if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
          }).pipe(
            Effect.andThen(Deferred.await(exitedDeferred).pipe(Effect.timeoutOption(stopTimeout))),
            Effect.asVoid,
          ),
        };
      }),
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

export async function runSandboxBootCli(args: ReadonlyArray<string>): Promise<void> {
  const home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  const port = Number(process.env.T3CODE_PORT ?? 3773);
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
