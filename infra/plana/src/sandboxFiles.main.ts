#!/usr/bin/env node
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectSlug } from "@t3tools/contracts/sandbox";
import { reserveOutputs, publishOutputs } from "@t3tools/shared/sandboxOutputs";
import * as Alchemy from "alchemy";
import { Self } from "alchemy/Self";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import {
  finalizeWritableCacheDir,
  projectOutputsMount,
  fetchSandboxFilesCredentials,
  runSandboxFiles,
  sandboxFilesConfigFromEnv,
  waitForWritableCacheClean,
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
  if (project !== undefined) yield* reserveOutputs(projectOutputsMount(project).path);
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
    const releasedClean = yield* Ref.make(false);
    const target = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory, prefix: ".outputs-" }),
      (dir) => fs.remove(dir).pipe(Effect.ignore),
    );
    const cacheDir = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory, prefix: ".cache-" }),
      (dir) =>
        finalizeWritableCacheDir(dir, path, directory).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, paths),
          Effect.tap((result) => Ref.set(releasedClean, !result.preserved)),
          Effect.asVoid,
        ),
    );
    yield* mount({ ...options, path: target, cacheDir });
    // Wait for rclone's VFS writeback to finish while the mount is still alive; any still-dirty
    // cache after unmount is preserved by finalizeWritableCacheDir rather than deleted.
    yield* Effect.addFinalizer(() =>
      waitForWritableCacheClean(cacheDir, path).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, paths),
        Effect.asVoid,
      ),
    );
    yield* publishOutputs(path, target).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, paths),
    );
    return {
      path,
      wasReleasedClean: () => Ref.get(releasedClean),
    };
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
