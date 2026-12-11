import * as NodeOS from "node:os";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RouteStore } from "portless";

import {
  ExecutorShareError,
  shareExecutorTailnet,
  tailnetOrigin,
  unshareExecutorTailnet,
} from "./executor-tailnet.ts";

const proxyPort = 1355;
const routes = new RouteStore(`${NodeOS.homedir()}/.t3-executor-portless`);
const hostname = (dir: string) => `executor-${(Hash.string(dir) >>> 0).toString(36)}.localhost`;
const routeFailure = (cause: unknown) => new ExecutorShareError({ message: String(cause) });

const startProxy = Effect.fn("executor.startProxy")(function* () {
  const path = yield* Path.Path;
  const cli = yield* path.fromFileUrl(new URL("./cli.js", import.meta.resolve("portless")));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      process.execPath,
      [
        cli,
        "proxy",
        "start",
        "--https",
        "--skip-trust",
        "-p",
        String(proxyPort),
        "--tld",
        "localhost",
      ],
      {
        env: { PORTLESS_STATE_DIR: routes.dir, PORTLESS_LAN: "0", PORTLESS_SYNC_HOSTS: "0" },
        extendEnv: true,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
      },
    ),
  );
  if (Number(code) !== 0)
    return yield* new ExecutorShareError({ message: "Could not start the local Portless proxy." });
});

const marker = (dir: string) => `${dir}/tailnet-origin`;

const previousOrigin = Effect.fn("executor.previousOrigin")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(marker(dir))) return yield* fs.readFileString(marker(dir));
});

export const unshareExecutor = Effect.fn("executor.unshare")(function* (dir: string, pid?: number) {
  const fs = yield* FileSystem.FileSystem;
  const previous = yield* previousOrigin(dir);
  if (previous) {
    yield* unshareExecutorTailnet(previous);
    yield* fs.remove(marker(dir));
  }
  if (pid && (yield* fs.exists(routes.getRoutesPath()))) {
    yield* Effect.try({ try: () => routes.remove([hostname(dir)], pid), catch: routeFailure });
  }
});

// beta.83 allows exactly one HTTPS browser origin in addition to loopback.
export const executorOrigin = Effect.fn("executor.origin")(function* (dir: string, port: number) {
  const mode = yield* Config.schema(
    Schema.Literals(["auto", "local", "off"]),
    "EXECUTOR_SHARE",
  ).pipe(Config.withDefault("auto"));
  if (mode === "off") return;
  if (mode === "auto") {
    const origin = yield* tailnetOrigin(port, yield* previousOrigin(dir)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (origin) return origin;
    yield* Console.error(
      "Private Tailscale Serve unavailable or port occupied. Using local access.",
    );
  }
  return yield* startProxy().pipe(
    Effect.as(`https://${hostname(dir)}:${proxyPort}`),
    Effect.catch((error) => Console.error(String(error)).pipe(Effect.as(undefined))),
  );
});

export const shareExecutor = Effect.fn("executor.share")(function* (
  dir: string,
  port: number,
  pid: number,
  origin: string,
) {
  if (new URL(origin).hostname === hostname(dir)) {
    yield* Effect.tryPromise({
      try: () => routes.register({ hostnames: [hostname(dir)], pid, port }),
      catch: routeFailure,
    });
  } else {
    const fs = yield* FileSystem.FileSystem;
    const temp = yield* fs.makeTempFileScoped({ directory: dir });
    yield* fs.writeFileString(temp, origin);
    yield* fs.rename(temp, marker(dir));
    yield* shareExecutorTailnet(origin, port);
  }
  yield* Console.error(
    `Executor dashboard: ${origin}\nGet a one-time sign-in link with vp run executor:seed --pair`,
  );
}, Effect.scoped);
