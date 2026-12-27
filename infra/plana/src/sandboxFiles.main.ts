#!/usr/bin/env node
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectSlug } from "@t3tools/contracts/sandbox";
import {
  optionalNonEmptyRedacted,
  optionalNonEmptyString,
} from "@t3tools/shared/planaOptionalConfig";
import { reserveOutputs, publishOutputs } from "@t3tools/shared/sandboxOutputs";
import * as Alchemy from "alchemy";
import { Self } from "alchemy/Self";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  projectOutputsMount,
  fetchSandboxFilesCredentials,
  SANDBOX_FILES_MOUNTS,
  superviseSandboxFilesMount,
  type SandboxFilesMount,
} from "./sandboxFiles.ts";

const decodeProjectSlug = Schema.decodeUnknownEffect(ProjectSlug);
const runtimeContext: Alchemy.BaseRuntimeContext = {
  Type: "Plana.Sandbox",
  id: "SandboxFiles",
  env: process.env,
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

const MountBucketHost = Cloudflare.R2.MountBucketLive.pipe(
  Layer.provide(Layer.succeed(Self, { Type: "Plana.Sandbox", LogicalId: "SandboxFiles" })),
  // Alchemy exposes cacheDir but not writeback or locking. Exec in place so the OS lock
  // follows rclone through shutdown, including across simultaneous --project helpers.
  Layer.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    ChildProcessSpawner.make((command) => {
      if (
        command._tag !== "StandardCommand" ||
        command.command !== "rclone" ||
        command.args[0] !== "mount" ||
        command.args.includes("--read-only")
      ) {
        return spawner.spawn(command);
      }
      const index = command.args.indexOf("--cache-dir");
      const cacheDir = command.args[index + 1];
      if (index < 0 || typeof cacheDir !== "string") {
        return Effect.die("Writable rclone mount requires a persistent cache directory");
      }
      return spawner.spawn(
        ChildProcess.make(
          "setpriv",
          [
            "--pdeathsig=TERM",
            "flock",
            "--nonblock",
            "--no-fork",
            `${cacheDir}.lock`,
            "rclone",
            ...command.args,
            "--vfs-write-back=0s",
          ],
          command.options,
        ),
      );
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

const program = Effect.gen(function* () {
  const configured = Option.all({
    url: yield* optionalNonEmptyString("PLANA_PROJECT_FILES_URL"),
    token: yield* optionalNonEmptyRedacted("PLANA_PROJECT_FILES_TOKEN"),
  });
  if (Option.isNone(configured)) {
    return yield* Effect.logInfo("PLANA_PROJECT_FILES_URL/TOKEN not set; no files to mount");
  }
  const { url, token } = configured.value;
  const credentialsClient = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(url.replace(/\/+$/, ""))),
    HttpClient.mapRequest(HttpClientRequest.bearerToken(Redacted.value(token).trim())),
  );
  const [, , flag, slug] = process.argv;
  if (flag !== undefined && (flag !== "--project" || process.argv.length !== 4)) {
    return yield* Effect.die("Usage: plana-sandbox-files [--project <slug>]");
  }
  const project =
    slug === undefined ? undefined : projectOutputsMount(yield* decodeProjectSlug(slug));
  if (project) yield* reserveOutputs(project.path);
  const { mount } = yield* Cloudflare.R2.MountBucket();
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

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
    yield* mount({ ...options, path: target });
    yield* publishOutputs(path, target);
    return path;
  });
  const deps = {
    mount: mountFiles,
    fetchCredentials: (mount: SandboxFilesMount) =>
      fetchSandboxFilesCredentials(credentialsClient, mount),
  };
  yield* Effect.forEach(
    project ? [project] : SANDBOX_FILES_MOUNTS,
    (entry) => superviseSandboxFilesMount(deps, entry),
    { concurrency: "unbounded", discard: true },
  );
}).pipe(
  Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
  Effect.provide(MountBucketHost),
);

NodeRuntime.runMain(program);
