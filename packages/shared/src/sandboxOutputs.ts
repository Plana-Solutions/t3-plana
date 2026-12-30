import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const SANDBOX_FILES_ROOT = "/mnt/plana";
export const SANDBOX_OUTPUTS_PATH = `${SANDBOX_FILES_ROOT}/outputs`;

// The sandbox runs as root. A non-directory ancestor blocks even recursive mkdir.
const unavailable = "/dev/null/plana-outputs-unavailable";

const replaceLink = Effect.fn("SandboxOutputs.replaceLink")(function* (
  path: string,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({
    directory: paths.dirname(path),
    prefix: ".publish-",
  });
  const link = paths.join(dir, "link");
  yield* fs.symlink(target, link);
  yield* fs.rename(link, path);
}, Effect.scoped);

export const reserveOutputs = Effect.fn("SandboxOutputs.reserve")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const directory = paths.dirname(path);
  yield* fs.makeDirectory(directory, { recursive: true });
  const existing = yield* fs.lstat(path).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  if (existing?.type === "SymbolicLink" && path !== SANDBOX_OUTPUTS_PATH) return;
  if (existing && existing.type !== "SymbolicLink") {
    if (existing.type === "Directory" && (yield* fs.readDirectory(path)).length === 0) {
      yield* fs.remove(path);
    } else {
      const recovery = yield* fs.makeTempDirectory({ directory, prefix: ".local-recovery-" });
      yield* fs.rename(path, paths.join(recovery, paths.basename(path)));
      yield* Effect.logWarning("Preserved local sandbox outputs outside company storage", {
        path,
        recovery,
      });
    }
  }
  yield* replaceLink(path, unavailable);
});

export const publishOutputs = Effect.fn("SandboxOutputs.publish")(function* (
  path: string,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.acquireRelease(replaceLink(path, target), () =>
    Effect.gen(function* () {
      // A newer mount may already own the public path while this writer drains.
      if ((yield* fs.readLink(path)) === target) yield* replaceLink(path, unavailable);
    }).pipe(Effect.catch((error) => Effect.logError("Could not withdraw sandbox outputs", error))),
  );
});
