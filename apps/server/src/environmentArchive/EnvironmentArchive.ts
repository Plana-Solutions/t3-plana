import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { HandoffGit } from "../peer/handoff/HandoffGit.ts";
import { ProcessRunner } from "../processRunner.ts";
import * as ArchiveStore from "./ArchiveStore.ts";

/**
 * Keeps the whole environment in object storage so its machine can be deleted: the database,
 * state files, provider transcripts, and every checkout as a handoff bundle. A new machine
 * restores files and database before the server opens it, and checkouts once it runs.
 */
export class EnvironmentArchive extends Context.Service<
  EnvironmentArchive,
  {
    /** Writes a new archive unless nothing changed since the last one. */
    readonly archive: Effect.Effect<void>;
  }
>()("t3/environmentArchive/EnvironmentArchive") {}

export class EnvironmentArchiveError extends Schema.TaggedError<EnvironmentArchiveError>()(
  "EnvironmentArchiveError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const MANIFEST_KEY = "manifest.json";
const ARCHIVE_INTERVAL = Duration.minutes(5);
const SHUTDOWN_ARCHIVE_TIMEOUT = Duration.minutes(2);
// Provider transcripts live outside T3's home; agents resume their sessions from them.
const PROVIDER_SESSION_DIRS = [".claude/projects", ".codex/sessions"];

const Checkout = Schema.Struct({
  kind: Schema.Literals(["main", "worktree"]),
  repoRoot: Schema.String,
  path: Schema.String,
  handoffId: Schema.String,
  bundleKey: Schema.String,
  branch: Schema.NullOr(Schema.String),
  tip: Schema.String,
  snapshot: Schema.String,
  baseRemoteUrl: Schema.NullOr(Schema.String),
});
type Checkout = typeof Checkout.Type;

const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  archiveId: Schema.String,
  createdAt: Schema.String,
  databaseKey: Schema.String,
  filesKey: Schema.String,
  homeKey: Schema.NullOr(Schema.String),
  checkouts: Schema.Array(Checkout),
  skipped: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
});
type Manifest = typeof Manifest.Type;
const ManifestJson = Schema.fromJsonString(Manifest);
const decodeManifest = Schema.decodeUnknownEffect(ManifestJson);
const encodeManifest = Schema.encodeEffect(ManifestJson);

/** Checkouts the pre-start restore downloaded, applied once the server runs. */
const PendingRestore = Schema.Struct({
  checkouts: Schema.Array(Schema.Struct({ ...Checkout.fields, bundlePath: Schema.String })),
});
const PendingRestoreJson = Schema.fromJsonString(PendingRestore);
const decodePendingRestore = Schema.decodeEffect(PendingRestoreJson);
const encodePendingRestore = Schema.encodeEffect(PendingRestoreJson);

const restoreDir = (baseDir: string, path: Path.Path) => path.join(baseDir, "archive-restore");
const pendingRestorePath = (baseDir: string, path: Path.Path) =>
  path.join(restoreDir(baseDir, path), "pending.json");

const managedKeys = (manifest: Manifest) => [
  manifest.databaseKey,
  manifest.filesKey,
  ...(manifest.homeKey === null ? [] : [manifest.homeKey]),
  ...manifest.checkouts.map((checkout) => checkout.bundleKey),
];

const NON_INTERACTIVE_GIT = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" };

const runChecked = Effect.fn("EnvironmentArchive.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly okCodes?: ReadonlyArray<number> } = {},
) {
  const runner = yield* ProcessRunner;
  const result = yield* runner.run({
    command,
    args,
    cwd: options.cwd,
    env: NON_INTERACTIVE_GIT,
    timeout: Duration.minutes(10),
    maxOutputBytes: 4 * 1024 * 1024,
    outputMode: "truncate",
  });
  if (result.code === null || !(options.okCodes ?? [0]).includes(result.code)) {
    return yield* new EnvironmentArchiveError({
      detail: `${command} ${args.join(" ")} exited ${result.code}: ${result.stderr.trim()}`,
    });
  }
  return result.stdout;
});

/** Tar entries that exist, relative to `cwd`. */
const existingEntries = Effect.fn(function* (cwd: string, entries: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.filter(entries, (entry) =>
    fs.exists(path.join(cwd, entry)).pipe(Effect.orElseSucceed(() => false)),
  );
});

/** GNU tar exits 1 when a file changed while it was read; the next archive catches up. */
const tarCreate = (out: string, cwd: string, entries: ReadonlyArray<string>, exclude: string[]) =>
  runChecked(
    "tar",
    [
      "-czf",
      out,
      "-C",
      cwd,
      "--warning=no-file-changed",
      ...exclude.map((pattern) => `--exclude=${pattern}`),
      ...entries,
    ],
    { okCodes: [0, 1] },
  );

/**
 * Before the server opens its database: on a machine with no database, restores the latest
 * archive's database and files, and downloads the checkouts for the server to apply. Does
 * nothing without archive storage, on a machine that kept its disk, or before a first archive.
 */
export const restoreBeforeStart = Effect.fn("EnvironmentArchive.restoreBeforeStart")(function* (
  config: Pick<ServerConfig["Service"], "baseDir" | "dbPath">,
) {
  const store = yield* ArchiveStore.fromEnv;
  if (Option.isNone(store)) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(config.dbPath)) return;
  const manifestBytes = yield* store.value.get(MANIFEST_KEY);
  if (manifestBytes === undefined) return;
  const manifest = yield* decodeManifest(new TextDecoder().decode(manifestBytes));
  yield* Effect.logInfo("Restoring this environment from its archive.", {
    archiveId: manifest.archiveId,
    createdAt: manifest.createdAt,
  });

  const dir = restoreDir(config.baseDir, path);
  yield* fs.remove(dir, { recursive: true, force: true });
  yield* fs.makeDirectory(dir, { recursive: true });
  const download = Effect.fn(function* (key: string, to: string) {
    const bytes = yield* store.value.get(key);
    if (bytes === undefined) {
      return yield* new EnvironmentArchiveError({ detail: `Archive object ${key} is missing.` });
    }
    yield* fs.writeFile(to, bytes);
  });

  const filesPath = path.join(dir, "files.tar.gz");
  yield* download(manifest.filesKey, filesPath);
  yield* runChecked("tar", ["-xzf", filesPath, "-C", config.baseDir]);
  if (manifest.homeKey !== null) {
    const homePath = path.join(dir, "home.tar.gz");
    yield* download(manifest.homeKey, homePath);
    yield* runChecked("tar", ["-xzf", homePath, "-C", NodeOS.homedir()]);
  }
  const checkouts = yield* Effect.forEach(manifest.checkouts, (checkout, index) => {
    const bundlePath = path.join(dir, `${index}.bundle`);
    return download(checkout.bundleKey, bundlePath).pipe(Effect.as({ ...checkout, bundlePath }));
  });
  yield* fs.writeFileString(
    pendingRestorePath(config.baseDir, path),
    yield* encodePendingRestore({ checkouts }),
  );
  // Last: a database on disk means the restore is done, so a failure above retries on next boot.
  const dbStaging = `${config.dbPath}.restoring`;
  yield* download(manifest.databaseKey, dbStaging);
  yield* fs.remove(`${config.dbPath}-wal`, { force: true });
  yield* fs.remove(`${config.dbPath}-shm`, { force: true });
  yield* fs.rename(dbStaging, config.dbPath);
});

const make = Effect.gen(function* () {
  const storeOption = yield* ArchiveStore.fromEnv;
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const handoffGit = yield* HandoffGit;
  const runner = yield* ProcessRunner;
  const lock = yield* Semaphore.make(1);
  const provide = <A, E>(
    effect: Effect.Effect<A, E, ProcessRunner | FileSystem.FileSystem | Path.Path>,
  ) =>
    effect.pipe(
      Effect.provideService(ProcessRunner, runner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  let lastFingerprint: string | undefined;

  if (Option.isNone(storeOption)) {
    return EnvironmentArchive.of({ archive: Effect.void });
  }
  const store = storeOption.value;

  /** The checkout at its original path: a fresh repository, the branch, and the working tree. */
  const restoreMainCheckout = Effect.fn("EnvironmentArchive.restoreMainCheckout")(function* (
    checkout: Checkout & { readonly bundlePath: string },
  ) {
    const git = (args: ReadonlyArray<string>) =>
      provide(runChecked("git", ["-C", checkout.path, ...args]));
    const restoreRef = "refs/t3code/restore";
    yield* fs.makeDirectory(checkout.path, { recursive: true });
    yield* git(["init", "--quiet"]);
    if (checkout.baseRemoteUrl !== null) {
      yield* git(["remote", "add", "origin", checkout.baseRemoteUrl]);
      yield* git(["fetch", "--quiet", "--no-tags", "origin"]);
    }
    yield* git([
      "fetch",
      "--quiet",
      "--no-tags",
      checkout.bundlePath,
      `+refs/t3code/handoff/${checkout.handoffId}/snapshot:${restoreRef}`,
    ]);
    yield* git(
      checkout.branch === null
        ? ["checkout", "--quiet", "--detach", checkout.tip]
        : ["checkout", "--quiet", "-B", checkout.branch, checkout.tip],
    );
    yield* git(["checkout", "--quiet", "--no-overlay", restoreRef, "--", "."]);
    yield* git(["reset", "--quiet", checkout.tip, "--", "."]);
    yield* git(["update-ref", "-d", restoreRef]);
    if (checkout.branch !== null && checkout.baseRemoteUrl !== null) {
      yield* git(["branch", "--quiet", `--set-upstream-to=origin/${checkout.branch}`]).pipe(
        Effect.ignore,
      );
    }
  });

  const restoreCheckout = Effect.fn("EnvironmentArchive.restoreCheckout")(function* (
    checkout: Checkout & { readonly bundlePath: string },
  ) {
    if (checkout.kind === "main") return yield* restoreMainCheckout(checkout);
    yield* handoffGit.apply({
      repoRoot: checkout.repoRoot,
      worktreePath: checkout.path,
      handoffId: checkout.handoffId,
      bundlePath: checkout.bundlePath,
      branch: checkout.branch,
      tip: checkout.tip,
      snapshot: checkout.snapshot,
    });
  });

  /** Applies the checkouts the pre-start restore downloaded. Ones already on disk are kept. */
  const finishRestore = Effect.fn("EnvironmentArchive.finishRestore")(function* () {
    const pendingPath = pendingRestorePath(config.baseDir, path);
    if (!(yield* fs.exists(pendingPath))) return;
    const pending = yield* decodePendingRestore(yield* fs.readFileString(pendingPath));
    // Main checkouts first: worktrees are added to them.
    const ordered = [
      ...pending.checkouts.filter((checkout) => checkout.kind === "main"),
      ...pending.checkouts.filter((checkout) => checkout.kind === "worktree"),
    ];
    for (const checkout of ordered) {
      if (yield* fs.exists(checkout.path)) continue;
      yield* restoreCheckout(checkout).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not restore a checkout from the archive.", {
            path: checkout.path,
            cause,
          }),
        ),
      );
    }
    yield* fs.remove(restoreDir(config.baseDir, path), { recursive: true, force: true });
    yield* Effect.logInfo("Restored this environment's checkouts from its archive.");
  });

  const fingerprint = Effect.gen(function* () {
    const stats = yield* Effect.forEach([config.dbPath, `${config.dbPath}-wal`], (file) =>
      fs.stat(file).pipe(
        Effect.map((info) => `${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`),
        Effect.orElseSucceed(() => "-"),
      ),
    );
    return stats.join("|");
  });

  /** Every project checkout and its worktrees, main checkout first. */
  const listCheckouts = Effect.gen(function* () {
    const projects = yield* sql<{ workspaceRoot: string }>`
      SELECT DISTINCT workspace_root AS "workspaceRoot" FROM projection_projects
      WHERE deleted_at IS NULL
    `;
    const found: Array<{ kind: "main" | "worktree"; repoRoot: string; path: string }> = [];
    for (const { workspaceRoot } of projects) {
      const listed = yield* provide(
        runChecked("git", ["-C", workspaceRoot, "worktree", "list", "--porcelain"]),
      ).pipe(Effect.orElseSucceed(() => ""));
      const paths = listed
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length));
      const [repoRoot, ...worktrees] = paths;
      if (repoRoot === undefined) continue;
      found.push({ kind: "main", repoRoot, path: repoRoot });
      for (const worktree of worktrees) {
        if (yield* fs.exists(worktree)) found.push({ kind: "worktree", repoRoot, path: worktree });
      }
    }
    return found.filter(
      (checkout, index) => found.findIndex((other) => other.path === checkout.path) === index,
    );
  });

  const writeArchive = Effect.fn("EnvironmentArchive.writeArchive")(function* () {
    if (yield* fs.exists(pendingRestorePath(config.baseDir, path))) return;
    const current = yield* fingerprint;
    if (current === lastFingerprint) return;
    const previousBytes = yield* store.get(MANIFEST_KEY);
    const previous =
      previousBytes === undefined
        ? undefined
        : yield* decodeManifest(new TextDecoder().decode(previousBytes)).pipe(
            Effect.orElseSucceed(() => undefined),
          );

    // Archives are written one at a time, so the start time names one uniquely.
    const archiveId = (yield* Clock.currentTimeMillis).toString(36);
    const prefix = `archives/${archiveId}`;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-" });

    // A consistent copy of the live database, without stopping writers.
    const databaseFile = path.join(tmp, "statev2.sqlite");
    yield* sql`VACUUM INTO ${databaseFile}`;
    yield* store.put(`${prefix}/statev2.sqlite`, yield* fs.readFile(databaseFile));

    const stateEntry = path.relative(config.baseDir, config.stateDir);
    const filesPath = path.join(tmp, "files.tar.gz");
    yield* provide(
      tarCreate(
        filesPath,
        config.baseDir,
        yield* provide(
          existingEntries(config.baseDir, [
            stateEntry,
            path.relative(config.baseDir, config.workflowsDir),
          ]),
        ),
        [
          `${stateEntry}/statev2.sqlite*`,
          `${stateEntry}/logs`,
          `${stateEntry}/server-runtime.json`,
        ],
      ),
    );
    yield* store.put(`${prefix}/files.tar.gz`, yield* fs.readFile(filesPath));

    const home = NodeOS.homedir();
    const homeEntries = yield* provide(existingEntries(home, PROVIDER_SESSION_DIRS));
    let homeKey: string | null = null;
    if (homeEntries.length > 0) {
      const homePath = path.join(tmp, "home.tar.gz");
      yield* provide(tarCreate(homePath, home, homeEntries, []));
      homeKey = `${prefix}/home.tar.gz`;
      yield* store.put(homeKey, yield* fs.readFile(homePath));
    }

    const checkouts: Array<Checkout> = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    const targets = yield* listCheckouts;
    for (const [index, target] of targets.entries()) {
      const handoffId = `archive-${archiveId}-${index}`;
      const packed = yield* handoffGit
        .pack({ cwd: target.path, handoffId, outDir: tmp })
        .pipe(Effect.result);
      if (packed._tag === "Failure") {
        skipped.push({ path: target.path, reason: packed.failure.message });
        continue;
      }
      const bundleKey = `${prefix}/bundles/${index}.bundle`;
      yield* store.put(bundleKey, yield* fs.readFile(packed.success.bundlePath));
      checkouts.push({
        ...target,
        handoffId,
        bundleKey,
        branch: packed.success.branch,
        tip: packed.success.tip,
        snapshot: packed.success.snapshot,
        baseRemoteUrl: packed.success.baseRemoteUrl,
      });
    }

    const manifest: Manifest = {
      version: 1,
      archiveId,
      createdAt: DateTime.formatIso(yield* DateTime.now),
      databaseKey: `${prefix}/statev2.sqlite`,
      filesKey: `${prefix}/files.tar.gz`,
      homeKey,
      checkouts,
      skipped,
    };
    // The manifest is the commit point: a new machine only ever reads a complete archive.
    yield* store.put(MANIFEST_KEY, new TextEncoder().encode(yield* encodeManifest(manifest)));
    lastFingerprint = current;
    if (skipped.length > 0) {
      yield* Effect.logWarning("Some checkouts could not be archived.", { skipped });
    }
    if (previous !== undefined) {
      yield* Effect.forEach(managedKeys(previous), (key) => store.remove(key).pipe(Effect.ignore), {
        discard: true,
      });
    }
  }, Effect.scoped);

  const archive = lock
    .withPermits(1)(writeArchive())
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not archive this environment.", { cause }),
      ),
    );

  // In the background so cloning doesn't hold up startup. Archiving waits for it: until then
  // the pending restore makes every archive a no-op rather than one missing the checkouts.
  yield* finishRestore().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not finish restoring this environment.", { cause }),
    ),
    Effect.andThen(archive.pipe(Effect.repeat(Schedule.spaced(ARCHIVE_INTERVAL)))),
    Effect.forkScoped,
  );
  // A machine deleted while idle has an archive from its last change; this covers a clean stop.
  yield* Effect.addFinalizer(() =>
    archive.pipe(Effect.timeout(SHUTDOWN_ARCHIVE_TIMEOUT), Effect.ignore),
  );
  return EnvironmentArchive.of({ archive });
});

export const layer = Layer.effect(EnvironmentArchive, make);
