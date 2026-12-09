// @effect-diagnostics nodeBuiltinImport:off - Process supervisor manages child signals and files directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SANDBOX_BOOT_STATUS_PATH,
  SandboxBootPhase,
  type SandboxBootFailureReason,
} from "@t3tools/contracts/sandbox";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const encodeBootPhase = Schema.encodeSync(Schema.fromJsonString(SandboxBootPhase));

const BackupTargetSchema = Schema.fromJsonString(
  Schema.Struct({
    Bucket: Schema.String.check(Schema.isNonEmpty()),
    Endpoint: Schema.String.check(Schema.isNonEmpty()),
    Prefix: Schema.String.check(Schema.isNonEmpty()),
  }),
);
const decodeBackupTarget = Schema.decodeUnknownOption(BackupTargetSchema);

export interface SandboxBackupTarget {
  readonly bucket: string;
  readonly endpoint: string;
  readonly prefix: string;
}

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
}

export interface SandboxBootDeps {
  readonly dbExists: (dbPath: string) => Effect.Effect<boolean>;
  readonly writeStatus: (statusPath: string, phase: SandboxBootPhase) => Effect.Effect<void>;
  readonly fetchBackupTarget: (
    url: string,
    token: string,
  ) => Effect.Effect<SandboxBackupTarget, SandboxBootStepError>;
  readonly runCommand: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
    readonly umaskPrivate?: boolean;
  }) => Effect.Effect<void, SandboxBootStepError>;
  readonly probeServerReady: (port: number) => Effect.Effect<boolean>;
  readonly startLongLived: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
  }) => Effect.Effect<
    { readonly stop: Effect.Effect<void>; readonly exited: Effect.Effect<number> },
    SandboxBootStepError
  >;
  readonly awaitShutdownSignal: Effect.Effect<void>;
}

const BACKUP_CREDENTIALS_RETRIES = 4;
const BACKUP_RESTORE_RETRIES = 3;
const SERVER_READY_TIMEOUT = Duration.seconds(30);

function r2Env(config: SandboxBootConfig): Readonly<Record<string, string>> {
  return {
    AWS_CONTAINER_CREDENTIALS_FULL_URI: config.backupCredentialsUrl ?? "",
    AWS_CONTAINER_AUTHORIZATION_TOKEN: config.backupToken ?? "",
    AWS_EC2_METADATA_DISABLED: "true",
  };
}

function replicaUrl(target: SandboxBackupTarget): string {
  return `s3://${target.bucket}/${target.prefix}statev2.sqlite?endpoint=${target.endpoint}&region=auto`;
}

function filesRemoteUrl(target: SandboxBackupTarget): string {
  return `:s3,provider=Cloudflare,env_auth=true,no_check_bucket=true,endpoint='${target.endpoint}':${target.bucket}/${target.prefix}files`;
}

/**
 * Bounded Effect supervisor for a Plana sandbox container (`t3 sandbox-boot`).
 * Writes typed `SandboxBootPhase` transitions atomically so `SandboxWake` can distinguish
 * an active restore from a fatal restore error or a stuck container.
 */
export const runSandboxBoot = Effect.fn("SandboxBoot.run")(function* (
  config: SandboxBootConfig,
  deps: SandboxBootDeps,
) {
  const dbPath = NodePath.join(config.stateDir, "statev2.sqlite");

  const reportPhase = (
    phase:
      | { readonly phase: "restoring" }
      | { readonly phase: "starting" }
      | { readonly phase: "serving" }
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

  const backupsEnabled =
    Boolean(config.backupToken?.trim()) && Boolean(config.backupCredentialsUrl?.trim());
  const hasDbInitially = yield* deps.dbExists(dbPath);
  const needsRestore = backupsEnabled && !hasDbInitially;

  let backupTarget: SandboxBackupTarget | undefined;
  if (backupsEnabled) {
    if (needsRestore) {
      yield* reportPhase({ phase: "restoring" });
    }
    backupTarget = yield* deps
      .fetchBackupTarget(config.backupCredentialsUrl!, config.backupToken!)
      .pipe(
        Effect.tapError(() => (needsRestore ? reportPhase({ phase: "restoring" }) : Effect.void)),
        Effect.retry({
          schedule: Schedule.spaced("2 seconds"),
          times: BACKUP_CREDENTIALS_RETRIES,
        }),
        Effect.tapError((error) =>
          reportPhase({
            phase: "failed",
            reason: "backup_credentials_failed",
            detail: error.detail,
          }),
        ),
      );
  }

  if (needsRestore && backupTarget !== undefined) {
    const target = backupTarget;
    const env = r2Env(config);
    const restoreAttempt = Effect.gen(function* () {
      yield* reportPhase({ phase: "restoring" });
      yield* deps.runCommand({
        command: "rclone",
        args: ["copy", filesRemoteUrl(target), config.stateDir],
        env,
        umaskPrivate: true,
      });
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
        env,
      });
    });

    yield* restoreAttempt.pipe(
      Effect.retry({
        schedule: Schedule.spaced("3 seconds"),
        times: BACKUP_RESTORE_RETRIES,
      }),
      Effect.tapError((error) =>
        reportPhase({
          phase: "failed",
          reason: "backup_restore_failed",
          detail: error.detail,
        }),
      ),
    );
  }

  yield* reportPhase({ phase: "starting" });

  const syncFiles =
    backupTarget === undefined
      ? Effect.void
      : deps
          .runCommand({
            command: "rclone",
            args: [
              "sync",
              config.stateDir,
              filesRemoteUrl(backupTarget),
              "--include",
              "/settings.json",
              "--include",
              "/keybindings.json",
              "--include",
              "/attachments/**",
              "--include",
              "/secrets/**",
            ],
            env: r2Env(backupTarget ? config : config),
          })
          .pipe(Effect.ignore);

  const litestreamHandle =
    backupTarget === undefined
      ? undefined
      : yield* deps.startLongLived({
          command: "litestream",
          args: ["replicate", dbPath, replicaUrl(backupTarget)],
          env: r2Env(config),
        });

  const serverHandle = yield* deps.startLongLived({
    command: "t3",
    args: config.serverArgs,
  });

  const syncFiber =
    backupTarget === undefined
      ? undefined
      : yield* Effect.sleep("60 seconds").pipe(
          Effect.andThen(syncFiles),
          Effect.forever,
          Effect.forkChild,
        );

  const readyCheck = yield* deps.probeServerReady(config.serverPort).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("250 millis"),
      until: (ready) => ready,
    }),
    Effect.timeoutOption(SERVER_READY_TIMEOUT),
    Effect.raceFirst(
      serverHandle.exited.pipe(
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
    Effect.tapError((error) =>
      reportPhase({
        phase: "failed",
        reason: error.reason,
        detail: error.detail,
      }),
    ),
  );

  if (Option.isSome(readyCheck)) {
    yield* reportPhase({ phase: "serving" });
  }

  // Run until shutdown signal or server exit, then flush backups cleanly.
  yield* Effect.raceFirst(deps.awaitShutdownSignal, serverHandle.exited.pipe(Effect.asVoid)).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        yield* serverHandle.stop;
        if (syncFiber !== undefined) {
          yield* Fiber.interrupt(syncFiber);
        }
        yield* syncFiles;
        if (litestreamHandle !== undefined) {
          yield* litestreamHandle.stop;
        }
      }),
    ),
  );
});

function makeLiveDeps(): SandboxBootDeps {
  return {
    dbExists: (dbPath) => Effect.sync(() => NodeFS.existsSync(dbPath)),
    writeStatus: (statusPath, phase) =>
      Effect.sync(() => {
        const tmpPath = `${statusPath}.tmp.${process.pid}`;
        NodeFS.writeFileSync(tmpPath, `${encodeBootPhase(phase)}\n`, { mode: 0o644 });
        NodeFS.renameSync(tmpPath, statusPath);
      }),
    fetchBackupTarget: (url, token) =>
      Effect.tryPromise({
        try: async () => {
          const response = await fetch(url, {
            headers: { authorization: token },
            signal: AbortSignal.timeout(15_000),
          });
          if (!response.ok) {
            throw new Error(`backup credentials returned HTTP ${response.status}`);
          }
          const decoded = decodeBackupTarget(await response.text());
          if (Option.isNone(decoded)) {
            throw new Error("backup credentials payload was malformed");
          }
          return {
            bucket: decoded.value.Bucket,
            endpoint: decoded.value.Endpoint,
            prefix: decoded.value.Prefix,
          };
        },
        catch: (error) =>
          new SandboxBootStepError({
            reason: "backup_credentials_failed",
            detail: error instanceof Error ? error.message : String(error),
          }),
      }),
    runCommand: ({ command, args, env, umaskPrivate }) =>
      Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            const previousUmask = umaskPrivate ? process.umask(0o077) : undefined;
            const child = NodeChildProcess.spawn(command, [...args], {
              env: env ? { ...process.env, ...env } : process.env,
              stdio: "inherit",
            });
            if (previousUmask !== undefined) {
              process.umask(previousUmask);
            }
            child.once("error", reject);
            child.once("exit", (code) => {
              if (code === 0) resolve();
              else reject(new Error(`${command} exited with code ${code ?? -1}`));
            });
          }),
        catch: (error) =>
          new SandboxBootStepError({
            reason: "backup_restore_failed",
            detail: error instanceof Error ? error.message : String(error),
          }),
      }),
    probeServerReady: (port) =>
      Effect.tryPromise({
        try: async () => {
          const response = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`, {
            signal: AbortSignal.timeout(2_000),
          });
          return response.ok;
        },
        catch: () => false,
      }).pipe(Effect.catch(() => Effect.succeed(false))),
    startLongLived: ({ command, args, env }) =>
      Effect.sync(() => {
        const exitedDeferred = Deferred.makeUnsafe<number>();
        const child = NodeChildProcess.spawn(command, [...args], {
          env: env ? { ...process.env, ...env } : process.env,
          stdio: "inherit",
        });
        child.once("exit", (code) => {
          Deferred.doneUnsafe(exitedDeferred, Effect.exit(Effect.succeed(code ?? 0)));
        });
        child.once("error", () => {
          Deferred.doneUnsafe(exitedDeferred, Effect.exit(Effect.succeed(1)));
        });
        return {
          exited: Deferred.await(exitedDeferred),
          stop: Effect.sync(() => {
            if (child.exitCode === null && !child.killed) {
              child.kill("SIGTERM");
            }
          }).pipe(
            Effect.andThen(Deferred.await(exitedDeferred).pipe(Effect.timeoutOption("10 seconds"))),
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
  };
  await Effect.runPromise(
    runSandboxBoot(config, makeLiveDeps()).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          process.stderr.write(`t3 sandbox-boot failed (${error.reason}): ${error.detail}\n`);
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
