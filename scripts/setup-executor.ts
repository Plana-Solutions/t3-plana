import * as NodeOS from "node:os";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Net from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { seedExecutor } from "./executor-seed.ts";

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.dirname(import.meta.dirname);
  const seeded = yield* seedExecutor({
    sourceHost: process.env.EXECUTOR_SEED_SOURCE_HOST ?? "https://executor-next.planasolutions.ai",
    organization: Option.fromNullishOr(process.env.EXECUTOR_SEED_ORGANIZATION),
    slugs: (process.env.EXECUTOR_SEED_SLUGS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    dataDir: path.join(root, ".local", "executor"),
    rememberedHostFile: path.join(NodeOS.homedir(), ".local/state/executor/auth/host.json"),
  });
  const dir = path.join(root, ".t3", "userdata");
  const file = path.join(dir, "settings.json");
  yield* fs.makeDirectory(dir, { recursive: true });
  const settings = (yield* fs.exists(file))
    ? record(JSON.parse(yield* fs.readFileString(file)))
    : {};
  const servers = record(settings.mcpServers);
  const existing = record(servers.executor);
  const transport = record(existing.transport);
  const headers = Array.isArray(transport.headers)
    ? transport.headers.filter((header: unknown) => record(header).name !== "Authorization")
    : [];
  const next = {
    ...settings,
    mcpServers: {
      ...servers,
      executor: {
        ...existing,
        enabled: true,
        transport: {
          ...(transport.type === "http" ? transport : {}),
          type: "http",
          url: seeded.mcpUrl,
          headers: [
            ...headers,
            { name: "Authorization", value: `Bearer ${seeded.password}`, sensitive: true },
          ],
        },
      },
    },
    mcpAppPages: { ...record(settings.mcpAppPages), server: "executor" },
  };
  const temp = yield* fs.makeTempFileScoped({ directory: dir, prefix: ".settings-" });
  yield* fs.writeFileString(temp, JSON.stringify(next, null, 2));
  yield* fs.rename(temp, file);
}).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer]), NodeRuntime.runMain);
