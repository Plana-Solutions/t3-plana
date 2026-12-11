#!/usr/bin/env node

import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpAppPagesSettings, McpServers } from "@t3tools/contracts";
import * as Net from "@t3tools/shared/Net";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { readMcpServerSnippets } from "@t3tools/shared/serverSettings";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";

import {
  acquireExecutorSetupLock,
  DEFAULT_SOURCE_HOST,
  seedExecutor,
  startLocalExecutor,
  stopLocalExecutor,
} from "./executor-seed.ts";

const Settings = Schema.StructWithRest(
  Schema.Struct({
    mcpServers: Schema.optionalKey(McpServers),
    mcpAppPages: Schema.optionalKey(McpAppPagesSettings),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const parseSettings = Schema.decodeEffect(fromLenientJson(Schema.Unknown));
const decodeSettings = Schema.decodeUnknownEffect(Settings);
const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(Settings));

export const setupExecutor = Effect.fn("setup-executor.setupExecutor")(function* (options: {
  readonly root: string;
}) {
  const path = yield* Path.Path;
  const dataDir = path.join(options.root, ".local", "executor");
  const sourceHost = yield* Config.String("EXECUTOR_SEED_SOURCE_HOST").pipe(
    Config.withDefault(DEFAULT_SOURCE_HOST),
  );
  const organization = yield* Config.option(Config.String("EXECUTOR_SEED_ORGANIZATION"));
  const slugs = yield* Config.String("EXECUTOR_SEED_SLUGS").pipe(Config.withDefault(""));
  return yield* Effect.gen(function* () {
    const seeded = yield* seedExecutor({
      sourceHost,
      share: true,
      organization,
      slugs: slugs
        .split(",")
        .map((slug) => slug.trim())
        .filter(Boolean),
      dataDir,
      rememberedHostFile: path.join(NodeOS.homedir(), ".local/state/executor/auth/host.json"),
    });
    yield* Console.error("Worktree Executor ready. Choose Pair Executor in T3 to sign in.");
    return seeded;
  }).pipe(Effect.onError(() => stopLocalExecutor(dataDir).pipe(Effect.ignore)));
}, Effect.scoped);

export const connectExecutor = Effect.fn("setup-executor.connectExecutor")(function* (options: {
  readonly root: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dataDir = path.join(options.root, ".local", "executor");
  yield* acquireExecutorSetupLock(options.root);
  return yield* Effect.gen(function* () {
    const seeded = yield* startLocalExecutor(dataDir, true);
    const dir = path.join(options.root, ".t3", "userdata");
    const file = path.join(dir, "settings.json");
    const settings = (yield* fs.exists(file))
      ? yield* parseSettings(yield* fs.readFileString(file)).pipe(
          Effect.map(readMcpServerSnippets),
          Effect.flatMap(decodeSettings),
        )
      : {};
    const existing = settings.mcpServers?.executor;
    const transport = existing?.transport.type === "http" ? existing.transport : undefined;
    const next = {
      ...settings,
      mcpServers: {
        ...settings.mcpServers,
        executor: {
          ...existing,
          enabled: existing?.enabled ?? true,
          transport: {
            ...transport,
            type: "http" as const,
            url: `${seeded.url}/mcp`,
            headers: [
              ...(transport?.headers ?? []).filter(
                (header) => header.name.toLowerCase() !== "authorization",
              ),
              { name: "Authorization", value: `Bearer ${seeded.password}`, sensitive: true },
            ],
          },
        },
      },
      mcpAppPages: { server: "executor", hidden: [], ...settings.mcpAppPages },
    };
    yield* fs.makeDirectory(dir, { recursive: true });
    const temp = yield* fs.makeTempFileScoped({ directory: dir, prefix: ".settings-" });
    yield* fs.chmod(temp, 0o600);
    yield* fs.writeFileString(temp, yield* encodeSettings(next));
    yield* fs.rename(temp, file);
    yield* Console.error("Worktree Executor connected. Choose Pair Executor in T3 to sign in.");
    return seeded;
  }).pipe(Effect.onError(() => stopLocalExecutor(dataDir).pipe(Effect.ignore)));
}, Effect.scoped);

const command = Command.make("setup-executor", {}, () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* setupExecutor({ root: path.dirname(import.meta.dirname) });
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, Net.layer]),
    NodeRuntime.runMain,
  );
}
