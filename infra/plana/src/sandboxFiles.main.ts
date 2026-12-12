#!/usr/bin/env node
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectSlug } from "@t3tools/contracts/sandbox";
import * as Alchemy from "alchemy";
import { Self } from "alchemy/Self";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import {
  fetchSandboxFilesCredentials,
  runSandboxFiles,
  sandboxFilesConfigFromEnv,
} from "./sandboxFiles.ts";

const decodeProjectSlug = Schema.decodeUnknownEffect(ProjectSlug);
const config = sandboxFilesConfigFromEnv(process.env);
const runtimeContext: Alchemy.BaseRuntimeContext = {
  Type: "Plana.Sandbox",
  id: "SandboxFiles",
  env: process.env,
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

const MountBucketHost = Cloudflare.R2.MountBucketLive.pipe(
  Layer.provide(Layer.succeed(Self, { Type: "Plana.Sandbox", LogicalId: "SandboxFiles" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

const program = Effect.gen(function* () {
  if (!config) {
    return yield* Effect.logInfo("PLANA_PROJECT_FILES_URL/TOKEN not set; no files to mount");
  }
  const [, , flag, slug] = process.argv;
  if (flag !== undefined && (flag !== "--project" || process.argv.length !== 4)) {
    return yield* Effect.die("Usage: plana-sandbox-files [--project <slug>]");
  }
  const project = slug === undefined ? undefined : yield* decodeProjectSlug(slug);
  const mountClient = yield* Cloudflare.R2.MountBucket();
  const httpClient = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const mount = (options: Cloudflare.R2.MountAnyBucketOptions) =>
    mountClient.mount(options).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));

  // Atomically swap a symlink for read-write mounts so renewal never exposes a local directory.
  const mountFiles = Effect.fn("SandboxFiles.mount")(function* (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) {
    const path = options.path;
    if (!path || options.mode !== "read-write") return yield* mount(options);
    const directory = paths.dirname(path);
    yield* fs.makeDirectory(directory, { recursive: true });
    const target = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory, prefix: ".outputs-" }),
      (dir) => fs.remove(dir).pipe(Effect.ignore),
    );
    const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "plana-cache-" });
    yield* mount({ ...options, path: target, cacheDir });
    const link = `${target}.link`;
    yield* Effect.acquireRelease(fs.symlink(target, link), () =>
      fs.remove(link, { force: true }).pipe(Effect.ignore),
    );
    const existing = yield* fs.lstat(path).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (existing?.type === "Directory") yield* fs.remove(path);
    yield* Effect.acquireRelease(
      existing?.type === "SymbolicLink" ? fs.rename(link, path) : fs.symlink(target, path),
      () =>
        Effect.gen(function* () {
          if ((yield* fs.readLink(path).pipe(Effect.orElseSucceed(() => ""))) === target) {
            yield* fs.remove(path).pipe(Effect.ignore);
          }
          // rclone buffers random-access writes for five seconds after close.
          yield* Effect.sleep("7 seconds");
        }),
    );
    return path;
  });
  yield* runSandboxFiles(
    {
      mount: mountFiles,
      fetchCredentials: (m) =>
        fetchSandboxFilesCredentials(config, m).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
    },
    project,
  );
}).pipe(Effect.provide(MountBucketHost));

NodeRuntime.runMain(program);
