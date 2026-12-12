#!/usr/bin/env node
// Runs inside a Plana sandbox next to `t3 sandbox-boot`: mounts the org's R2 files with Alchemy's
// `Cloudflare.R2.MountBucket` and renews their credentials. Bundled into the sandbox image.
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

// `MountBucket` is written for a host Alchemy deployed and asks it for a runtime context. Mounting
// uses none of it: credentials come from the policy API, not from bindings.
const runtimeContext: Alchemy.BaseRuntimeContext = {
  Type: "Plana.Sandbox",
  id: "SandboxFiles",
  env: process.env,
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

// `MountBucketLive` finds the process spawner when it is built, so it is built over the platform.
const MountBucketHost = Cloudflare.R2.MountBucketLive.pipe(
  Layer.provide(Layer.succeed(Self, { Type: "Plana.Sandbox", LogicalId: "SandboxFiles" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

const program = Effect.gen(function* () {
  if (config === undefined) {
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

  // Switch new opens to the next FUSE mount before draining the previous writer. Mounting
  // in place would expose a writable local directory between those two operations.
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
    const link = target + ".link";
    yield* Effect.acquireRelease(fs.symlink(target, link), () =>
      fs.remove(link, { force: true }).pipe(Effect.ignore),
    );
    // Previous images mounted directly on this directory. Never replace local files.
    const existing = yield* fs.lstat(path).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (existing?.type === "Directory") yield* fs.remove(path);
    const publish =
      existing?.type === "SymbolicLink" ? fs.rename(link, path) : fs.symlink(target, path);
    yield* Effect.acquireRelease(publish, () =>
      Effect.gen(function* () {
        const current = yield* fs.readLink(path).pipe(Effect.orElseSucceed(() => ""));
        if (current === target) yield* fs.remove(path).pipe(Effect.ignore);
        // rclone buffers random-access writes for five seconds after close.
        yield* Effect.sleep("7 seconds");
      }),
    );
    return path;
  });
  yield* runSandboxFiles(
    {
      mount: mountFiles,
      fetchCredentials: (mount) =>
        fetchSandboxFilesCredentials(config, mount).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
    },
    project,
  );
}).pipe(Effect.provide(MountBucketHost));

NodeRuntime.runMain(program);
