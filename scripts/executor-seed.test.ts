// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fake CLI answers inside a synchronous spawner callback.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fake CLI answers inside a synchronous spawner callback.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Net from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { seedExecutor } from "./executor-seed.ts";

const SOURCE = "https://next.example";
const LOCAL = { url: "http://127.0.0.1:4999", password: "local-password" };

/** Stands in for the `executor` CLI: a hosted source with apps, and the worktree's local server. */
function fakeExecutor(options: {
  readonly signedIn: boolean;
  readonly rememberedHostFile: string;
}) {
  const calls: Array<ReadonlyArray<string>> = [];
  const commits: Record<string, string> = { app_notes: "c1", app_executor: "e1" };
  let signedIn = options.signedIn;
  const localApps: Array<{ id: string; slug: string; name: string }> = [];

  const reply = (argv: ReadonlyArray<string>, env: Record<string, unknown>) => {
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    const dataDir = String(env.EXECUTOR_DATA_DIR);
    const settingsFile = NodePath.join(dataDir, "service.json");
    const [group, subcommand] = argv;
    if (group === "login") {
      signedIn = true;
      NodeFS.writeFileSync(options.rememberedHostFile, JSON.stringify({ host: SOURCE }));
      return { exitCode: 0 };
    }
    if (group === "service" && subcommand === "set") {
      const settings = NodeFS.existsSync(settingsFile)
        ? JSON.parse(NodeFS.readFileSync(settingsFile, "utf8"))
        : {};
      if (argv[2] === "port") settings.port = Number(argv[3]);
      else settings.env = { ...settings.env, [argv[3] ?? ""]: argv[4] };
      NodeFS.writeFileSync(settingsFile, JSON.stringify(settings));
      return { exitCode: 0 };
    }
    if (group === "service" && subcommand === "start") {
      NodeFS.writeFileSync(NodePath.join(dataDir, "server.json"), JSON.stringify(LOCAL));
      return { exitCode: 0 };
    }
    if (flag("--host") === SOURCE) {
      if (!signedIn) return { exitCode: 1, stdout: '{"error":{"code":"NotSignedIn"}}' };
      if (subcommand === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { id: "app_executor", slug: "executor", name: "Executor" },
            { id: "app_notes", slug: "sample-notes", name: "Sample Notes" },
          ]),
        };
      }
      const out = flag("--out") ?? "";
      NodeFS.mkdirSync(out, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(out, "index.ts"), "export {};\n");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ revision: { commit: commits[flag("--app") ?? ""] } }),
      };
    }
    assert.equal(flag("--host"), LOCAL.url);
    assert.equal(env.EXECUTOR_API_KEY, LOCAL.password);
    if (subcommand === "list") return { exitCode: 0, stdout: JSON.stringify(localApps) };
    if (subcommand === "create") {
      const name = flag("--name") ?? "";
      const app = {
        id: `local_${localApps.length + 1}`,
        slug: name.toLowerCase().replace(" ", "-"),
        name,
      };
      localApps.push(app);
      return { exitCode: 0, stdout: JSON.stringify(app) };
    }
    if (subcommand === "source") return { exitCode: 0, stdout: '{"revision":{"commit":"head"}}' };
    const id = `dpl_${calls.length}`;
    return {
      exitCode: 0,
      stdout: JSON.stringify({ app: { activeDeployment: id }, deployment: { id } }),
    };
  };

  const spawner = ChildProcessSpawner.make((command) => {
    assert.isTrue(ChildProcess.isStandardCommand(command));
    const standard = command as ChildProcess.StandardCommand;
    const argv = standard.args.map(String);
    calls.push(argv);
    const { exitCode, stdout = "" } = reply(argv, standard.options.env ?? {});
    return Effect.succeed(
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
    );
  });
  return { calls, commits, localApps, spawner };
}

const setup = Effect.fn("test.setup")(function* (options: { readonly signedIn: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "executor-seed-test-" });
  const rememberedHostFile = NodePath.join(root, "host.json");
  const fake = fakeExecutor({ ...options, rememberedHostFile });
  const seed = (slugs: ReadonlyArray<string> = []) =>
    seedExecutor({
      sourceHost: SOURCE,
      organization: Option.none(),
      slugs,
      dataDir: NodePath.join(root, "executor"),
      rememberedHostFile,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
  return { fake, seed, rememberedHostFile };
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
      const { fake, seed } = yield* setup({ signedIn: true });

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
    }),
  );

  it.effect("signs in to the source host and keeps the CLI's default host", () =>
    Effect.gen(function* () {
      const { fake, seed, rememberedHostFile } = yield* setup({ signedIn: false });
      const previous = '{"host":"https://default.example"}';
      NodeFS.writeFileSync(rememberedHostFile, previous);

      yield* seed(["sample-notes"]);
      assert.isTrue(fake.calls.some((argv) => argv[0] === "login"));
      assert.equal(NodeFS.readFileSync(rememberedHostFile, "utf8"), previous);
    }),
  );

  it.effect("names the slugs the source host does not have", () =>
    Effect.gen(function* () {
      const { seed } = yield* setup({ signedIn: true });

      const error = yield* seed(["sample-notes", "missing", "also-missing"]).pipe(Effect.flip);
      assert.equal(error._tag, "SeedAppsMissingError");
      assert.include(error.message, "missing, also-missing");
    }),
  );
});
