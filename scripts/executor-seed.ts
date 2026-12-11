#!/usr/bin/env node

import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Net from "@t3tools/shared/Net";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { openExecutorSetupLock } from "./lib/executor-setup-lock.ts";
import { executorOrigin, shareExecutor, unshareExecutor } from "./lib/executor-share.ts";

export const DEFAULT_SOURCE_HOST = "https://executor-next.planasolutions.ai";
// Every Executor ships its own `executor` app, so copying it would only add a duplicate.
const BUILT_IN_APP = "executor";
const SERVICE_ENV = {
  // Executor fixes key storage on a data directory's first start; file storage avoids a
  // keychain prompt per worktree.
  EXECUTOR_KEY_STORAGE: "file",
  EXECUTOR_APPS_PLATFORM: "true",
};

const localServiceEnv = (dataDir: string) => ({
  EXECUTOR_DATA_DIR: dataDir,
  ...SERVICE_ENV,
  EXECUTOR_ACCESS_TOKEN: undefined,
  EXECUTOR_API_KEY: undefined,
  EXECUTOR_ENCRYPTION_KEY: undefined,
  EXECUTOR_PORT: undefined,
  EXECUTOR_BROWSER_ORIGIN: undefined,
});

const Apps = Schema.Array(
  Schema.Struct({ id: Schema.String, slug: Schema.String, name: Schema.String }),
);
type App = (typeof Apps.Type)[number];
const AppSource = Schema.Struct({ revision: Schema.Struct({ commit: Schema.String }) });
const CreatedApp = Schema.Struct({ id: Schema.String });
const Deployed = Schema.Struct({
  app: Schema.Struct({ activeDeployment: Schema.String }),
  deployment: Schema.Struct({ id: Schema.String }),
});
const CliFailure = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });
const SeedState = Schema.Record(
  Schema.String,
  Schema.Struct({ local: Schema.String, commit: Schema.String, slug: Schema.String }),
);
type SeedState = typeof SeedState.Type;
const ServiceSettings = Schema.Struct({
  port: Schema.optional(Schema.Number),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const ServerRegistration = Schema.Struct({ url: Schema.String, password: Schema.String });
const RunningServer = Schema.Struct({
  ...ServerRegistration.fields,
  pid: Schema.Int,
  browserOrigin: Schema.optional(Schema.String),
});
const LocalExecutor = Schema.Struct({ ...ServerRegistration.fields, mcpUrl: Schema.String });
const decodeCliFailure = Schema.decodeOption(Schema.fromJsonString(CliFailure));
const encodeSeedState = Schema.encodeEffect(Schema.fromJsonString(SeedState));
const encodeLocalExecutor = Schema.encodeEffect(Schema.fromJsonString(LocalExecutor));

export class ExecutorCommandError extends Schema.TaggedError<ExecutorCommandError>()(
  "ExecutorCommandError",
  {
    command: Schema.String,
    exitCode: Schema.Number,
    code: Schema.optional(Schema.String),
    stderr: Schema.String,
  },
) {
  override get message(): string {
    return `executor ${this.command} exited with code ${this.exitCode}.\n${this.stderr.trim()}`;
  }
}

export class SeedAppsMissingError extends Schema.TaggedError<SeedAppsMissingError>()(
  "SeedAppsMissingError",
  { host: Schema.String, slugs: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Not on ${this.host}: ${this.slugs.join(", ")}`;
  }
}

export class SeedOrganizationRequiredError extends Schema.TaggedError<SeedOrganizationRequiredError>()(
  "SeedOrganizationRequiredError",
  {},
) {
  override get message(): string {
    return "--organization is required with EXECUTOR_ACCESS_TOKEN. Unset the token to sign in interactively.";
  }
}

class ExecutorSetupLockError extends Schema.TaggedError<ExecutorSetupLockError>()(
  "ExecutorSetupLockError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not wait for this worktree's Executor setup to finish.";
  }
}

export interface SeedOptions {
  /** Hosted Executor to copy apps from. */
  readonly sourceHost: string;
  /** Required when EXECUTOR_ACCESS_TOKEN replaces an interactive sign-in. */
  readonly organization: Option.Option<string>;
  /** App slugs to copy; empty copies every app except the built-in one. */
  readonly slugs: ReadonlyArray<string>;
  readonly dataDir: string;
  readonly share?: boolean;
  /** The CLI's remembered default host, restored after a sign-in this run starts. */
  readonly rememberedHostFile: string;
}

const executorCommand = Effect.fn("executor-seed.executorCommand")(function* (
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions,
) {
  const path = yield* Path.Path;
  const launcher = yield* path.fromFileUrl(new URL(import.meta.resolve("executor/bin.mjs")));
  return ChildProcess.make(process.execPath, [launcher, ...args], options);
});

const executor = Effect.fn("executor-seed.executor")(function* (
  args: ReadonlyArray<string>,
  env: ChildProcess.CommandOptions["env"] = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = args.slice(0, 2).join(" ");
  const child = yield* spawner.spawn(
    yield* executorCommand(args, { env, extendEnv: true, stdin: "ignore" }),
  );
  const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    stream.pipe(Stream.decodeText(), Stream.mkString);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [text(child.stdout), text(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    const failure = decodeCliFailure(stdout);
    return yield* new ExecutorCommandError({
      command,
      exitCode,
      code: Option.getOrUndefined(Option.map(failure, ({ error }) => error.code)),
      stderr,
    });
  }
  return stdout;
}, Effect.scoped);

const executorJson = <A>(
  schema: Schema.Codec<A>,
  args: ReadonlyArray<string>,
  env?: ChildProcess.CommandOptions["env"],
) => executor(args, env).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))));

const readJsonFile = Effect.fn("executor-seed.readJsonFile")(function* <A>(
  schema: Schema.Codec<A>,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return Option.none<A>();
  return Option.some(
    yield* Schema.decodeEffect(Schema.fromJsonString(schema))(yield* fs.readFileString(file)),
  );
});

/** `executor login` approves a device code in a browser and makes the host the CLI's default. */
const signIn = Effect.fn("executor-seed.signIn")(function* (options: SeedOptions) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const previous = (yield* fs.exists(options.rememberedHostFile))
    ? Option.some(yield* fs.readFileString(options.rememberedHostFile))
    : Option.none<string>();
  yield* Console.error(`Sign in to ${options.sourceHost} to copy its apps.`);
  const login = yield* executorCommand(["login", "--host", options.sourceHost], {
    stdin: "inherit",
    stdout: "ignore",
    stderr: "inherit",
  });
  const exitCode = yield* spawner.spawn(login).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
    Effect.ensuring(
      Option.match(previous, {
        onNone: () => fs.remove(options.rememberedHostFile, { force: true }),
        onSome: (text) => fs.writeFileString(options.rememberedHostFile, text),
      }).pipe(Effect.orDie),
    ),
  );
  if (exitCode !== 0) {
    return yield* new ExecutorCommandError({ command: "login", exitCode, stderr: "" });
  }
});

export const startLocalExecutor = Effect.fn("executor-seed.startLocalExecutor")(function* (
  dataDir: string,
  share = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* Net.NetService;
  const env = localServiceEnv(dataDir);
  yield* fs.makeDirectory(dataDir, { recursive: true });
  // The data directory holds keys and the server password.
  yield* fs.writeFileString(path.join(dataDir, ".gitignore"), "*\n");

  // `service set` stops a running server, so change only what differs.
  const current = yield* executorJson(ServiceSettings, ["service", "get"], env);
  const port = current.port ?? (yield* net.reserveLoopbackPort());
  if (current.port === undefined) {
    yield* executor(["service", "set", "port", String(port)], env);
  }
  for (const [name, value] of Object.entries(SERVICE_ENV)) {
    if (current.env?.[name] !== value) yield* executor(["service", "set", "env", name, value], env);
  }
  const file = path.join(dataDir, "server.json");
  const origin = share ? yield* executorOrigin(dataDir, port) : undefined;
  if (share) {
    const running = Option.getOrUndefined(yield* readJsonFile(RunningServer, file));
    if (running && running.browserOrigin !== origin) yield* stopLocalExecutor(dataDir);
    if (!running) yield* unshareExecutor(dataDir);
  }
  const server = yield* launchExecutor(dataDir, origin);
  if (origin && server.browserOrigin === origin && server.url === `http://127.0.0.1:${port}`) {
    const published = yield* shareExecutor(dataDir, port, server.pid, origin).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Console.error(`Executor sharing failed. Using loopback only. ${error.message}`).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (!published) {
      yield* stopLocalExecutor(dataDir);
      return yield* launchExecutor(dataDir);
    }
  }
  return server;
});

const launchExecutor = Effect.fn("executor-seed.launchExecutor")(function* (
  dataDir: string,
  origin?: string,
) {
  const path = yield* Path.Path;
  const file = path.join(dataDir, "server.json");
  yield* executor(["service", "start"], {
    ...localServiceEnv(dataDir),
    EXECUTOR_BROWSER_ORIGIN: origin,
  });
  const registration = yield* readJsonFile(RunningServer, file);
  if (Option.isNone(registration)) {
    return yield* new ExecutorCommandError({
      command: "service start",
      exitCode: 0,
      stderr: `No server.json in ${dataDir}.`,
    });
  }
  return registration.value;
});

export const seedExecutor = Effect.fn("executor-seed.seedExecutor")(function* (
  options: SeedOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const accessToken = yield* Config.option(Config.Redacted("EXECUTOR_ACCESS_TOKEN"));
  if (Option.isSome(accessToken) && Option.isNone(options.organization)) {
    return yield* new SeedOrganizationRequiredError({});
  }
  const source = (args: ReadonlyArray<string>) => [
    "apps",
    ...args,
    "--host",
    options.sourceHost,
    ...Option.match(options.organization, {
      onNone: () => [],
      onSome: (organization) => ["--organization", organization],
    }),
  ];

  const local = yield* startLocalExecutor(options.dataDir, options.share);
  // Without --host the CLI prefers EXECUTOR_HOST or the signed-in host over the local server.
  const localApps = <A>(schema: Schema.Codec<A>, args: ReadonlyArray<string>) =>
    executorJson(schema, ["apps", ...args, "--host", local.url], {
      EXECUTOR_API_KEY: local.password,
      EXECUTOR_ACCESS_TOKEN: undefined,
    });

  const apps = yield* executorJson(Apps, source(["list"])).pipe(
    Effect.catchIf(
      (error) =>
        Option.isNone(accessToken) &&
        error._tag === "ExecutorCommandError" &&
        error.code === "NotSignedIn",
      () => signIn(options).pipe(Effect.andThen(executorJson(Apps, source(["list"])))),
    ),
  );
  const missing = options.slugs.filter((slug) => !apps.some((app) => app.slug === slug));
  if (missing.length > 0) {
    return yield* new SeedAppsMissingError({ host: options.sourceHost, slugs: missing });
  }
  const selected = apps.filter((app) =>
    options.slugs.length > 0 ? options.slugs.includes(app.slug) : app.slug !== BUILT_IN_APP,
  );

  const stateFile = path.join(options.dataDir, "seed-state.json");
  const saved = Option.getOrElse(yield* readJsonFile(SeedState, stateFile), (): SeedState => ({}));
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "executor-seed-" });
  // A run stopped between `create` and saving state leaves an app this run must adopt.
  const localAppList = yield* localApps(Apps, ["list"]);
  const localBySlug = new Map(localAppList.map((app) => [app.slug, app.id]));
  const localIds = new Set(localAppList.map((app) => app.id));

  const copy = Effect.fn("executor-seed.copy")(function* (state: SeedState, app: App) {
    const out = path.join(work, app.id);
    const { commit } = (yield* executorJson(
      AppSource,
      source(["source", "--app", app.id, "--out", out]),
    )).revision;
    const savedApp = state[app.id];
    const seeded = savedApp && localIds.has(savedApp.local) ? savedApp : undefined;
    if (seeded?.commit === commit) {
      yield* Console.error(`${app.slug}: up to date (${commit})`);
      return state;
    }

    yield* Console.error(`${app.slug}: deploying ${commit}`);
    const existing = seeded?.local ?? localBySlug.get(app.slug);
    const localId =
      existing ?? (yield* localApps(CreatedApp, ["create", "--name", app.name, "--files", out])).id;
    if (existing === undefined) {
      const head = (yield* localApps(AppSource, ["source", "--app", localId])).revision.commit;
      yield* localApps(Deployed, ["deploy", "--app", localId, "--commit", head]);
    } else {
      yield* localApps(Deployed, [
        "deploy",
        "--app",
        localId,
        "--files",
        out,
        "--message",
        `Seed from ${options.sourceHost} ${commit}`,
      ]);
    }
    const retained = Object.fromEntries(
      Object.entries(state).filter(([, entry]) => entry.local !== localId),
    );
    const next = { ...retained, [app.id]: { local: localId, commit, slug: app.slug } };
    const temporaryState = yield* fs.makeTempFileScoped({
      directory: options.dataDir,
      prefix: ".seed-state-",
    });
    yield* fs.writeFileString(temporaryState, yield* encodeSeedState(next));
    yield* fs.rename(temporaryState, stateFile);
    yield* Console.error(`${app.slug}: deployed ${commit} as ${localId}`);
    return next;
  });

  yield* Effect.reduce(selected, () => saved, copy);

  return { url: local.url, password: local.password, mcpUrl: `${local.url}/mcp` };
}, Effect.scoped);

export const stopLocalExecutor = Effect.fn("executor-seed.stopLocalExecutor")(function* (
  dataDir: string,
) {
  const path = yield* Path.Path;
  yield* readJsonFile(RunningServer, path.join(dataDir, "server.json")).pipe(
    Effect.flatMap((server) => unshareExecutor(dataDir, Option.getOrUndefined(server)?.pid)),
    Effect.onExit(() => executor(["service", "stop"], localServiceEnv(dataDir))),
  );
}, Effect.uninterruptible);

export const acquireExecutorSetupLock = Effect.fn("executor-seed.acquireExecutorSetupLock")(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const markerDir = path.join(root, ".t3");
    yield* fs.makeDirectory(markerDir, { recursive: true });
    yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          openExecutorSetupLock({
            file: path.join(markerDir, "executor-setup.sqlite"),
            timeout: 0,
          }),
        catch: (cause) => new ExecutorSetupLockError({ cause }),
      }),
      (db) => Effect.sync(() => db.close()),
    ).pipe(
      Effect.retry({
        schedule: Schedule.spaced("100 millis"),
        while: ({ cause }) => cause instanceof Error && "errcode" in cause && cause.errcode === 5,
      }),
    );
  },
);

const command = Command.make(
  "executor-seed",
  {
    slugs: Argument.String("slug").pipe(
      Argument.withDescription("App slugs to copy. Copies every app except `executor` when empty."),
      Argument.variadic(),
    ),
    sourceHost: Flag.String("source-host").pipe(
      Flag.withDescription("Hosted Executor to copy apps from."),
      Flag.withDefault(DEFAULT_SOURCE_HOST),
    ),
    organization: Flag.String("organization").pipe(
      Flag.withDescription("Source organization. Required with EXECUTOR_ACCESS_TOKEN."),
      Flag.optional,
    ),
    pair: Flag.Boolean("pair").pipe(
      Flag.withDescription("Print a one-time browser sign-in link for this worktree."),
      Flag.withDefault(false),
    ),
    stop: Flag.Boolean("stop").pipe(
      Flag.withDescription("Stop this worktree's Executor instead of seeding it."),
      Flag.withDefault(false),
    ),
  },
  ({ slugs, sourceHost, organization, stop, pair }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = path.dirname(import.meta.dirname);
      const dataDir = path.join(root, ".local", "executor");
      yield* acquireExecutorSetupLock(root);
      if (stop) {
        yield* stopLocalExecutor(dataDir);
        yield* Console.error("Stopped this worktree's Executor.");
        return;
      }
      if (pair) {
        yield* Console.log((yield* executor(["service", "pair"], localServiceEnv(dataDir))).trim());
        return;
      }
      const seeded = yield* seedExecutor({
        sourceHost,
        organization,
        slugs,
        dataDir,
        rememberedHostFile: path.join(NodeOS.homedir(), ".local/state/executor/auth/host.json"),
      });
      yield* Console.log(yield* encodeLocalExecutor(seeded));
      yield* Console.error("Stop this worktree's Executor with vp run executor:seed --stop.");
    }).pipe(Effect.scoped),
).pipe(
  Command.withDescription(
    "Give this worktree its own Executor and copy apps into it from a hosted one. " +
      "Copies source only: accounts, schedules, OAuth clients and app data stay on the source host. " +
      "Prints { url, password, mcpUrl } for the local Executor.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, Net.layer]),
    NodeRuntime.runMain,
  );
}
