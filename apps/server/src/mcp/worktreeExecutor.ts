import { EXECUTOR_MCP_SERVER } from "@t3tools/shared/planaExecutor";
import {
  isManagedSettingPath,
  type ManagedPolicySummary,
  type OrchestrationV2ThreadShell,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { isProcessAlive } from "../serverRuntimeState.ts";

const loopback = Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/));
const decodeRegistration = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      url: loopback,
      password: Schema.NonEmptyString,
      pid: Schema.Int,
    }),
  ),
);

const restart = Effect.fn("WorktreeExecutor.restart")(
  function* (dataDir: string) {
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const path = yield* Effect.serviceOption(Path.Path);
    if (Option.isNone(spawner) || Option.isNone(path)) return false;
    // Resolve the host's pinned CLI. Never run a script supplied by the worktree.
    const launcher = yield* path.value.fromFileUrl(
      yield* Effect.try({
        try: () => new URL(import.meta.resolve("executor/bin.mjs")),
        catch: () => "Executor CLI unavailable" as const,
      }),
    );
    const child = yield* spawner.value.spawn(
      ChildProcess.make(process.execPath, [launcher, "service", "start"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        extendEnv: true,
        env: {
          EXECUTOR_DATA_DIR: dataDir,
          EXECUTOR_KEY_STORAGE: "file",
          EXECUTOR_APPS_PLATFORM: "true",
          EXECUTOR_ACCESS_TOKEN: undefined,
          EXECUTOR_API_KEY: undefined,
          EXECUTOR_ENCRYPTION_KEY: undefined,
          EXECUTOR_PORT: undefined,
          EXECUTOR_BROWSER_ORIGIN: undefined,
        },
      }),
    );
    return Number(yield* child.exitCode) === 0;
  },
  Effect.scoped,
  Effect.timeout("20 seconds"),
  Effect.orElseSucceed(() => false),
);

export const worktreeExecutor = Effect.fn("WorktreeExecutor.resolve")(function* (
  fs: FileSystem.FileSystem,
  worktree: string | null | undefined,
  policy: ManagedPolicySummary | undefined,
  intent: "prepare" | "list" | "gateway",
) {
  if (!worktree || isManagedSettingPath(policy, "mcpServers.executor")) return undefined;
  const dataDir = worktree + "/.local/executor";
  const readPrivate = (name: string) => {
    const file = dataDir + "/" + name;
    return fs.stat(file).pipe(
      Effect.filterOrFail((info) => info.type === "File" && (info.mode & 0o077) === 0),
      Effect.andThen(fs.readFileString(file)),
      Effect.option,
    );
  };
  const readLive = readPrivate("server.json").pipe(
    Effect.map((text) =>
      Option.getOrUndefined(
        text.pipe(
          Option.flatMap(decodeRegistration),
          Option.filter(({ pid, url }) => URL.canParse(url) && isProcessAlive(pid)),
        ),
      ),
    ),
  );
  let local = yield* readLive;
  if (!local) {
    const url = Option.getOrUndefined(yield* readPrivate("resume-url"));
    if (url === undefined) {
      // Older manual stops removed resume-url but left the imported app state behind.
      return (yield* fs.exists(dataDir + "/seed-state.json").pipe(Effect.orElseSucceed(() => true)))
        ? null
        : undefined;
    }
    if (!Schema.is(loopback)(url) || !URL.canParse(url)) return null;
    if (intent === "gateway") return null;
    if (intent === "prepare") {
      if (yield* restart(dataDir)) local = yield* readLive;
      if (!local) {
        yield* Effect.logWarning(
          "Could not resume the worktree Executor. Withholding the host Executor.",
        );
        return null;
      }
    } else {
      return {
        name: EXECUTOR_MCP_SERVER,
        transport: { type: "http", url: url + "/mcp", headers: [] },
      } satisfies ResolvedMcpServer;
    }
  }
  return {
    name: EXECUTOR_MCP_SERVER,
    transport: {
      type: "http",
      url: local.url + "/mcp",
      headers: [{ name: "Authorization", value: "Bearer " + local.password, sensitive: true }],
    },
  } satisfies ResolvedMcpServer;
});

export const gatewayThread = (name: string, policy: ManagedPolicySummary | undefined) =>
  Effect.fn("WorktreeExecutor.gatewayThread")(function* (
    thread: OrchestrationV2ThreadShell | null,
  ) {
    if (name !== EXECUTOR_MCP_SERVER || !thread?.worktreePath) return thread;
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    if (Option.isNone(fs)) return null;
    const localExecutor = yield* worktreeExecutor(fs.value, thread.worktreePath, policy, "gateway");
    return { ...thread, localExecutor };
  });
