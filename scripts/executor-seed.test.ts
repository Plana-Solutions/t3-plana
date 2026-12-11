import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Net from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { seedExecutor } from "./executor-seed.ts";

const SOURCE = "https://next.example";
const LOCAL = { url: "http://127.0.0.1:4999", password: "local-password" };

interface Reply {
  readonly exitCode: number;
  readonly stdout?: string;
}

function fakeExecutor(options: {
  readonly signedIn: boolean;
  readonly accessToken?: string;
  readonly rememberedHostFile: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { fs, path } = options;
  const calls: Array<ReadonlyArray<string>> = [];
  const commits: Record<string, string> = { app_notes: "c1", app_executor: "e1" };
  let signedIn = options.signedIn;
  const settings: { port?: number; env?: Record<string, string> } = {};
  const localApps: Array<{ id: string; slug: string; name: string }> = [];

  const reply = Effect.fn("test.fakeExecutor.reply")(function* (
    argv: ReadonlyArray<string>,
    env: Record<string, unknown>,
  ) {
    const flag = (name: string) => argv[argv.indexOf(name) + 1] ?? "";
    const ok = (stdout?: unknown): Reply =>
      stdout === undefined ? { exitCode: 0 } : { exitCode: 0, stdout: JSON.stringify(stdout) };
    const [group, subcommand] = argv;
    if (group === "login") {
      signedIn = true;
      yield* fs.writeFileString(options.rememberedHostFile, JSON.stringify({ host: SOURCE }));
      return ok();
    }
    if (group === "service") {
      if (subcommand === "get") return ok(settings);
      if (subcommand === "set" && argv[2] === "port") settings.port = Number(argv[3]);
      if (subcommand === "set" && argv[2] === "env") {
        settings.env = { ...settings.env, [argv[3] ?? ""]: argv[4] ?? "" };
      }
      if (subcommand === "start") {
        if (env.EXECUTOR_API_KEY && env.EXECUTOR_ENCRYPTION_KEY) {
          return { exitCode: 1, stdout: '{"error":{"code":"IncompatibleKeyStorage"}}' };
        }
        const serverFile = path.join(String(env.EXECUTOR_DATA_DIR), "server.json");
        const url = env.EXECUTOR_PORT ? `http://127.0.0.1:${env.EXECUTOR_PORT}` : LOCAL.url;
        yield* fs.writeFileString(serverFile, JSON.stringify({ ...LOCAL, url }));
      }
      return ok();
    }
    if (flag("--host") === SOURCE) {
      if (
        env.EXECUTOR_ACCESS_TOKEN
          ? !options.signedIn || !argv.includes("--organization")
          : !signedIn
      ) {
        return { exitCode: 1, stdout: '{"error":{"code":"NotSignedIn"}}' };
      }
      if (subcommand === "list") {
        return ok([
          { id: "app_executor", slug: "executor", name: "Executor" },
          { id: "app_notes", slug: "sample-notes", name: "Sample Notes" },
        ]);
      }
      yield* fs.makeDirectory(flag("--out"), { recursive: true });
      yield* fs.writeFileString(path.join(flag("--out"), "index.ts"), "export {};\n");
      return ok({ revision: { commit: commits[flag("--app")] } });
    }
    assert.equal(flag("--host"), LOCAL.url);
    if (env.EXECUTOR_ACCESS_TOKEN) {
      return { exitCode: 1, stdout: '{"error":{"code":"NotSignedIn"}}' };
    }
    assert.equal(env.EXECUTOR_API_KEY, LOCAL.password);
    if (subcommand === "list") return ok(localApps);
    if (subcommand === "create") {
      const name = flag("--name");
      const app = {
        id: `local_${localApps.length + 1}`,
        slug: name.toLowerCase().replace(" ", "-"),
        name,
      };
      localApps.push(app);
      return ok(app);
    }
    if (subcommand === "source") return ok({ revision: { commit: "head" } });
    const id = `dpl_${calls.length}`;
    return ok({ app: { activeDeployment: id }, deployment: { id } });
  });

  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("expected one command");
    const argv = command.args.slice(1).map(String);
    calls.push(argv);
    const inherited =
      options.accessToken === undefined
        ? {}
        : {
            EXECUTOR_ACCESS_TOKEN: options.accessToken,
            EXECUTOR_PORT: "4400",
            EXECUTOR_API_KEY: "hosted-api-key",
            EXECUTOR_ENCRYPTION_KEY: "hosted-encryption-key",
          };
    return reply(argv, { ...inherited, ...command.options.env }).pipe(
      Effect.orDie,
      Effect.map(({ exitCode, stdout = "" }) =>
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
  });
  return { calls, commits, localApps, spawner };
}

const setup = Effect.fn("test.setup")(function* (options: {
  readonly signedIn: boolean;
  readonly accessToken?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "executor-seed-test-" });
  const rememberedHostFile = path.join(root, "host.json");
  const fake = fakeExecutor({ ...options, rememberedHostFile, fs, path });
  const seed = (slugs: ReadonlyArray<string> = []) =>
    seedExecutor({
      sourceHost: SOURCE,
      organization: options.accessToken === undefined ? Option.none() : Option.some("source-org"),
      slugs,
      dataDir: path.join(root, "executor"),
      rememberedHostFile,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          EXECUTOR_ACCESS_TOKEN: options.accessToken,
        }),
      ),
    );
  return { fake, fs, seed, rememberedHostFile };
});

const localWrites = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(
    (argv) =>
      (argv[0] === "service" && argv[1] === "set") ||
      (argv.includes(LOCAL.url) && (argv[1] === "create" || argv[1] === "deploy")),
  );

it.layer(Layer.mergeAll(NodeServices.layer, Net.layer))("executor-seed", (it) => {
  it.effect("copies every app but the built-in one, then finds them up to date", () =>
    Effect.gen(function* () {
      const { fake, seed } = yield* setup({ signedIn: true, accessToken: "hosted-access-token" });

      const local = yield* seed();
      assert.deepEqual(local, { ...LOCAL, mcpUrl: `${LOCAL.url}/mcp` });
      const created = fake.calls.filter((argv) => argv[1] === "create");
      assert.deepEqual(
        created.map((argv) => argv[argv.indexOf("--name") + 1]),
        ["Sample Notes"],
      );

      fake.calls.length = 0;
      yield* seed();
      assert.deepEqual(localWrites(fake.calls), []);
    }),
  );

  it.effect("redeploys an app whose source commit changed", () =>
    Effect.gen(function* () {
      const { fake, seed } = yield* setup({ signedIn: true });
      yield* seed(["sample-notes"]);

      fake.commits.app_notes = "c2";
      fake.calls.length = 0;
      yield* seed(["sample-notes"]);
      const writes = localWrites(fake.calls);
      assert.deepEqual(
        writes.map((argv) => [argv[1], argv[argv.indexOf("--app") + 1], argv.includes("--files")]),
        [["deploy", "local_1", true]],
      );
    }),
  );

  it.effect("adopts a local app an interrupted run created", () =>
    Effect.gen(function* () {
      const { fake, seed } = yield* setup({ signedIn: true });
      fake.localApps.push({ id: "local_orphan", slug: "sample-notes", name: "Sample Notes" });

      yield* seed(["sample-notes"]);
      const writes = localWrites(fake.calls).filter((argv) => argv[0] === "apps");
      assert.deepEqual(
        writes.map((argv) => [argv[1], argv[argv.indexOf("--app") + 1]]),
        [["deploy", "local_orphan"]],
      );

      fake.localApps.length = 0;
      yield* seed(["sample-notes"]);
      assert.equal(fake.localApps.length, 1);
      assert.equal(fake.localApps[0]?.slug, "sample-notes");
    }),
  );

  it.effect("signs in to the source host and keeps the CLI's default host", () =>
    Effect.gen(function* () {
      const { fake, fs, seed, rememberedHostFile } = yield* setup({ signedIn: false });
      const previous = '{"host":"https://default.example"}';
      yield* fs.writeFileString(rememberedHostFile, previous);

      yield* seed(["sample-notes"]);
      assert.isTrue(fake.calls.some((argv) => argv[0] === "login"));
      assert.equal(yield* fs.readFileString(rememberedHostFile), previous);

      const invalid = yield* setup({ signedIn: false, accessToken: "expired-token" });
      const error = yield* invalid.seed().pipe(Effect.flip);
      assert.equal(error._tag, "ExecutorCommandError");
      assert.isFalse(invalid.fake.calls.some((argv) => argv[0] === "login"));
    }),
  );
});
