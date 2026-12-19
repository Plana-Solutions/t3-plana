// @effect-diagnostics nodeBuiltinImport:off - Sandbox files daemon runs under Node 22+ in the Daytona sandbox.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { type ProjectSlug, SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import {
  SANDBOX_FILES_ROOT,
  SANDBOX_OUTPUTS_PATH,
  reserveOutputs,
} from "@t3tools/shared/sandboxOutputs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChildProcess } from "effect/process";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

export interface SandboxFilesMount {
  readonly path: string;
  readonly mode: Cloudflare.R2.BucketMountMode;
  readonly credentialsPath: string;
}

export const SANDBOX_FILES_MOUNTS: ReadonlyArray<SandboxFilesMount> = [
  {
    path: `${SANDBOX_FILES_ROOT}/files`,
    mode: "read-only",
    credentialsPath: "/v1/project-files/files/r2-credentials",
  },
  {
    path: SANDBOX_OUTPUTS_PATH,
    mode: "read-write",
    credentialsPath: "/v1/project-files/outputs/r2-credentials",
  },
  {
    path: `${SANDBOX_FILES_ROOT}/projects`,
    mode: "read-only",
    credentialsPath: "/v1/project-files/r2-credentials",
  },
];

export const projectOutputsMount = (slug: ProjectSlug): SandboxFilesMount => ({
  path: `${SANDBOX_FILES_ROOT}/project-outputs/${slug}`,
  mode: "read-write",
  credentialsPath: `/v1/project-files/${slug}/outputs/r2-credentials`,
});

const RENEW_MARGIN = Duration.minutes(10);
// Checked against wall clock so paused-sandbox timer freezes still trigger renewal.
const TICK = Duration.seconds(30);
const WRITABLE_CACHE_FLUSH_POLL = Duration.millis(500);
const WRITABLE_CACHE_FLUSH_TIMEOUT = Duration.seconds(60);
const WRITABLE_CACHE_CLEAN_POLLS = 2;

const RFC3339_TIMESTAMP =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
const STRICT_INT64_TOKEN = /^-?(?:0|[1-9]\d*)$/u;
const PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,36}[a-z0-9]$/u;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_VFS_META_JSON_DEPTH = 32;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const isValidRfc3339Timestamp = (value: string): boolean => {
  if (!RFC3339_TIMESTAMP.test(value)) return false;
  const year = Number.parseInt(value.slice(0, 4), 10);
  const month = Number.parseInt(value.slice(5, 7), 10);
  const day = Number.parseInt(value.slice(8, 10), 10);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= maxDay;
};

// Match Go's `strings.EqualFold` on ASCII field names (including U+017F `ſ` -> `s` and U+212A `K` -> `k`).
const foldGoJsonKey = (key: string): string =>
  key.toLowerCase().replaceAll("\u017f", "s").replaceAll("\u212a", "k");

const parseStrictGoInt64 = (rawToken: string): number | undefined => {
  if (!STRICT_INT64_TOKEN.test(rawToken)) return undefined;
  const value = BigInt(rawToken);
  if (value < MIN_SAFE_BIGINT || value > MAX_SAFE_BIGINT) return undefined;
  return Number(value);
};

type StrictJsonValue =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly raw: string }
  | { readonly kind: "string"; readonly value: string; readonly hasEscape: boolean }
  | { readonly kind: "array"; readonly items: ReadonlyArray<StrictJsonValue> }
  | {
      readonly kind: "object";
      readonly entries: ReadonlyArray<{ readonly key: string; readonly value: StrictJsonValue }>;
    };

const parseStrictJson = (raw: string): StrictJsonValue | undefined => {
  let pos = 0;
  const len = raw.length;

  const skipWs = () => {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const parseString = ():
    | { readonly kind: "string"; readonly value: string; readonly hasEscape: boolean }
    | undefined => {
    if (raw.charCodeAt(pos) !== 0x22) return undefined;
    pos += 1;
    let out = "";
    let hasEscape = false;
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x22) {
        pos += 1;
        return { kind: "string", value: out, hasEscape };
      }
      if (ch < 0x20) return undefined;
      if (ch === 0x5c) {
        hasEscape = true;
        pos += 1;
        if (pos >= len) return undefined;
        const esc = raw[pos]!;
        pos += 1;
        switch (esc) {
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          case "/":
            out += "/";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "u": {
            const hex = raw.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/u.test(hex)) return undefined;
            out += String.fromCharCode(Number.parseInt(hex, 16));
            pos += 4;
            break;
          }
          default:
            return undefined;
        }
      } else {
        out += raw[pos]!;
        pos += 1;
      }
    }
    return undefined;
  };

  const parseNumber = (): { readonly kind: "number"; readonly raw: string } | undefined => {
    const start = pos;
    if (raw[pos] === "-") pos += 1;
    if (pos >= len) return undefined;
    if (raw[pos] === "0") {
      pos += 1;
    } else if (raw[pos]! >= "1" && raw[pos]! <= "9") {
      while (pos < len && raw[pos]! >= "0" && raw[pos]! <= "9") pos += 1;
    } else {
      return undefined;
    }
    if (pos < len && raw[pos] === ".") {
      pos += 1;
      const fracStart = pos;
      while (pos < len && raw[pos]! >= "0" && raw[pos]! <= "9") pos += 1;
      if (pos === fracStart) return undefined;
    }
    if (pos < len && (raw[pos] === "e" || raw[pos] === "E")) {
      pos += 1;
      if (pos < len && (raw[pos] === "+" || raw[pos] === "-")) pos += 1;
      const expStart = pos;
      while (pos < len && raw[pos]! >= "0" && raw[pos]! <= "9") pos += 1;
      if (pos === expStart) return undefined;
    }
    return { kind: "number", raw: raw.slice(start, pos) };
  };

  const parseValue = (depth: number): StrictJsonValue | undefined => {
    if (depth > MAX_VFS_META_JSON_DEPTH) return undefined;
    skipWs();
    if (pos >= len) return undefined;
    const ch = raw[pos]!;
    if (ch === "{") {
      pos += 1;
      skipWs();
      const entries: Array<{ readonly key: string; readonly value: StrictJsonValue }> = [];
      if (raw[pos] === "}") {
        pos += 1;
        return { kind: "object", entries };
      }
      for (;;) {
        skipWs();
        const keyNode = parseString();
        if (!keyNode) return undefined;
        skipWs();
        if (raw[pos] !== ":") return undefined;
        pos += 1;
        const valNode = parseValue(depth + 1);
        if (!valNode) return undefined;
        entries.push({ key: keyNode.value, value: valNode });
        skipWs();
        if (raw[pos] === "}") {
          pos += 1;
          return { kind: "object", entries };
        }
        if (raw[pos] !== ",") return undefined;
        pos += 1;
      }
    }
    if (ch === "[") {
      pos += 1;
      skipWs();
      const items: Array<StrictJsonValue> = [];
      if (raw[pos] === "]") {
        pos += 1;
        return { kind: "array", items };
      }
      for (;;) {
        const item = parseValue(depth + 1);
        if (!item) return undefined;
        items.push(item);
        skipWs();
        if (raw[pos] === "]") {
          pos += 1;
          return { kind: "array", items };
        }
        if (raw[pos] !== ",") return undefined;
        pos += 1;
      }
    }
    if (ch === '"') return parseString();
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    if (raw.startsWith("true", pos)) {
      pos += 4;
      return { kind: "boolean", value: true };
    }
    if (raw.startsWith("false", pos)) {
      pos += 5;
      return { kind: "boolean", value: false };
    }
    if (raw.startsWith("null", pos)) {
      pos += 4;
      return { kind: "null" };
    }
    return undefined;
  };

  const value = parseValue(0);
  if (!value) return undefined;
  skipWs();
  return pos === len ? value : undefined;
};

interface ParsedVfsMeta {
  readonly Dirty: boolean;
  readonly Size?: number | undefined;
  readonly Rs?: ReadonlyArray<{ readonly Pos: number; readonly Size: number }> | null | undefined;
}

const VFS_META_CANONICAL_KEYS: Readonly<Record<string, string>> = {
  modtime: "ModTime",
  atime: "ATime",
  size: "Size",
  rs: "Rs",
  fingerprint: "Fingerprint",
  dirty: "Dirty",
};

const VFS_RANGE_CANONICAL_KEYS: Readonly<Record<string, string>> = {
  pos: "Pos",
  size: "Size",
};

// Validate rclone's vfsMeta JSON using Go's `encoding/json` semantics: reject duplicate or
// case-folded field collisions (e.g. `"Dirty":false,"dirty":true`), non-integer numeric tokens
// (`5.0`, `5e0`), `\u`-escaped RFC 3339 timestamps, and invalid field types before reload.
export const parseStrictVfsMeta = (raw: string): ParsedVfsMeta | undefined => {
  const root = parseStrictJson(raw);
  if (!root || root.kind !== "object") return undefined;

  const seenFolded = new Set<string>();
  let dirty: boolean | undefined;
  let size: number | undefined;
  let rs: ReadonlyArray<{ readonly Pos: number; readonly Size: number }> | null | undefined;

  for (const { key, value } of root.entries) {
    const folded = foldGoJsonKey(key);
    if (seenFolded.has(folded)) return undefined;
    seenFolded.add(folded);
    const canonical = VFS_META_CANONICAL_KEYS[folded];
    if (canonical !== undefined && key !== canonical) return undefined;

    switch (canonical) {
      case "Dirty": {
        if (value.kind !== "boolean") return undefined;
        dirty = value.value;
        break;
      }
      case "ModTime":
      case "ATime": {
        if (value.kind === "null") break;
        if (value.kind !== "string" || value.hasEscape || !isValidRfc3339Timestamp(value.value)) {
          return undefined;
        }
        break;
      }
      case "Fingerprint": {
        if (value.kind !== "null" && value.kind !== "string") return undefined;
        break;
      }
      case "Size": {
        if (value.kind !== "number") return undefined;
        const parsedSize = parseStrictGoInt64(value.raw);
        if (parsedSize === undefined) return undefined;
        size = parsedSize;
        break;
      }
      case "Rs": {
        if (value.kind === "null") {
          rs = null;
          break;
        }
        if (value.kind !== "array") return undefined;
        const ranges: Array<{ readonly Pos: number; readonly Size: number }> = [];
        for (const item of value.items) {
          if (item.kind !== "object") return undefined;
          const seenRangeKeys = new Set<string>();
          let rangePos: number | undefined;
          let rangeSize: number | undefined;
          for (const entry of item.entries) {
            const rangeFolded = foldGoJsonKey(entry.key);
            if (seenRangeKeys.has(rangeFolded)) return undefined;
            seenRangeKeys.add(rangeFolded);
            const rangeCanonical = VFS_RANGE_CANONICAL_KEYS[rangeFolded];
            if (rangeCanonical !== undefined && entry.key !== rangeCanonical) return undefined;
            if (rangeCanonical === "Pos") {
              if (entry.value.kind !== "number") return undefined;
              rangePos = parseStrictGoInt64(entry.value.raw);
              if (rangePos === undefined) return undefined;
            } else if (rangeCanonical === "Size") {
              if (entry.value.kind !== "number") return undefined;
              rangeSize = parseStrictGoInt64(entry.value.raw);
              if (rangeSize === undefined) return undefined;
            }
          }
          if (rangePos === undefined || rangeSize === undefined) return undefined;
          ranges.push({ Pos: rangePos, Size: rangeSize });
        }
        rs = ranges;
        break;
      }
      default:
        break;
    }
  }

  if (dirty === undefined) return undefined;
  return { Dirty: dirty, Size: size, Rs: rs };
};

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const decodeStrictUtf8 = (bytes: Uint8Array): string | undefined => {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return undefined;
  }
  try {
    return strictUtf8Decoder.decode(bytes);
  } catch {
    return undefined;
  }
};

const readStrictUtf8File = Effect.fn("SandboxFiles.readStrictUtf8File")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(path).pipe(Effect.catch(() => Effect.undefined));
  if (bytes === undefined) return undefined;
  return decodeStrictUtf8(bytes);
});

export const parseStrictRecoveryMarkerMount = (raw: string): string | undefined => {
  const root = parseStrictJson(raw);
  if (!root || root.kind !== "object") return undefined;
  const seenFolded = new Set<string>();
  let mount: string | undefined;
  for (const { key, value } of root.entries) {
    const folded = foldGoJsonKey(key);
    if (seenFolded.has(folded)) return undefined;
    seenFolded.add(folded);
    if (folded === "mount") {
      if (key !== "mount" || value.kind !== "string" || value.value.length === 0) {
        return undefined;
      }
      mount = value.value;
    }
  }
  return mount;
};

const encodeRecoveryMarker = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mount: Schema.String,
      recovery: Schema.String,
      dirtyFiles: Schema.Array(Schema.String),
      recordedAtMs: Schema.Number,
    }),
  ),
);

const encodeConfirmedVfsMeta = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      Size: Schema.Number,
      Rs: Schema.Null,
      Dirty: Schema.Literal(false),
    }),
  ),
);

export type WritableCacheState =
  | { readonly status: "clean"; readonly clean: true }
  | { readonly status: "dirty"; readonly clean: false; readonly dirtyFiles: ReadonlyArray<string> }
  | {
      readonly status: "corrupt";
      readonly clean: false;
      readonly dirtyFiles: ReadonlyArray<string>;
    };

export type WritableRecoveryKind = "cache" | "guard";

const SANDBOX_MOUNT_UNAVAILABLE = "/dev/null/plana-outputs-unavailable";

export const writableMountLockPath = (paths: Path.Path, mountPath: string): string =>
  paths.join(paths.dirname(mountPath), `.lock-${paths.basename(mountPath)}.sqlite`);

export const writableCacheDirFor = (paths: Path.Path, mountPath: string): string =>
  paths.join(paths.dirname(mountPath), `.cache-${paths.basename(mountPath)}`);

export const writableRecoveryMarkerFor = (
  paths: Path.Path,
  mountPath: string,
  kind: WritableRecoveryKind = "cache",
  directory: string = paths.dirname(mountPath),
): string => paths.join(directory, `.recovery-required-${paths.basename(mountPath)}.${kind}.json`);

const legacyRecoveryMarkerFor = (
  paths: Path.Path,
  mountPath: string,
  directory: string = paths.dirname(mountPath),
): string => paths.join(directory, `.recovery-required-${paths.basename(mountPath)}.json`);

const previousKindRecoveryMarkerFor = (
  paths: Path.Path,
  mountPath: string,
  kind: WritableRecoveryKind,
  directory: string = paths.dirname(mountPath),
): string => paths.join(directory, `.recovery-required-${kind}-${paths.basename(mountPath)}.json`);

export const writableGuardPrefixFor = (paths: Path.Path, mountPath: string): string =>
  `.guard-${paths.basename(mountPath)}.`;

export const writableReplayBackupDirFor = (
  paths: Path.Path,
  mountPath: string,
  directory: string = paths.dirname(mountPath),
): string => paths.join(directory, `.replay-backup-${paths.basename(mountPath)}.dir`);

export const writableReplayStagePrefixFor = (paths: Path.Path, mountPath: string): string =>
  `.replay-stage-${paths.basename(mountPath)}.`;

export interface SingleShotRcloneRegistry {
  readonly register: (
    target: string,
    onRestartBlocked?: () => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly tryAcquire: (target: string) => {
    readonly allowed: boolean;
    readonly onRestartBlocked?: () => Effect.Effect<void>;
  };
}

export const makeSingleShotRcloneRegistry = (): SingleShotRcloneRegistry => {
  const active = new Map<
    string,
    { spawned: boolean; readonly onRestartBlocked?: () => Effect.Effect<void> }
  >();
  return {
    register: (target, onRestartBlocked) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          active.set(target, {
            spawned: false,
            ...(onRestartBlocked ? { onRestartBlocked } : {}),
          });
        }),
        () =>
          Effect.sync(() => {
            active.delete(target);
          }),
      ),
    tryAcquire: (target) => {
      const entry = active.get(target);
      if (!entry) return { allowed: true };
      if (entry.spawned) {
        return {
          allowed: false,
          ...(entry.onRestartBlocked ? { onRestartBlocked: entry.onRestartBlocked } : {}),
        };
      }
      entry.spawned = true;
      return { allowed: true };
    },
  };
};

// Prevent Alchemy's internal crash-restart loop from launching a second rclone against an
// unvalidated cache directory for the same guard target, and wrap Linux spawns with
// PR_SET_PDEATHSIG when python3 is available.
export const wrapRcloneSpawner = (
  base: ChildProcessSpawner["Service"],
  options: {
    readonly registry: SingleShotRcloneRegistry;
    readonly pdeathsig?: { readonly pid: () => number };
  },
): ChildProcessSpawner["Service"] => ({
  ...base,
  spawn: Effect.fn("ChildProcessSpawner.spawn")(function* (command) {
    if (
      command._tag === "StandardCommand" &&
      command.command === "rclone" &&
      command.args.every((arg): arg is string => typeof arg === "string")
    ) {
      const mountTarget = command.args[0] === "mount" ? command.args[2] : undefined;
      if (mountTarget !== undefined) {
        const decision = options.registry.tryAcquire(mountTarget);
        if (!decision.allowed) {
          if (decision.onRestartBlocked) {
            yield* decision.onRestartBlocked().pipe(Effect.ignore);
          }
          return yield* PlatformError.badArgument({
            module: "ChildProcessSpawner",
            method: "spawn",
            description: `Refusing internal rclone restart for ${mountTarget}; supervisor handles cache validation`,
          });
        }
      }
      if (options.pdeathsig) {
        return yield* base.spawn(
          ChildProcess.make(
            "/usr/bin/python3",
            ["-c", RCLONE_PDEATHSIG_PYTHON, String(options.pdeathsig.pid()), ...command.args],
            command.options,
          ),
        );
      }
    }
    return yield* base.spawn(command);
  }),
});

const replaceMountLink = Effect.fn("SandboxFiles.replaceMountLink")(function* (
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

export const reserveMountPath = Effect.fn("SandboxFiles.reserveMountPath")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* reserveOutputs(path);
  // `reserveOutputs` returns early on existing symlinks for paths other than `/mnt/plana/outputs`.
  // Once the exclusive mount lock is held, reset any stale symlink left by a crashed helper back
  // to the non-directory sentinel so local writes fail until a fresh FUSE mount is published.
  const current = yield* fs.readLink(path).pipe(Effect.orElseSucceed(() => undefined));
  if (current !== SANDBOX_MOUNT_UNAVAILABLE) {
    yield* replaceMountLink(path, SANDBOX_MOUNT_UNAVAILABLE);
  }
});

// On Linux, bind every rclone child's lifetime to the helper via PR_SET_PDEATHSIG before
// exec'ing rclone in-place so an abrupt SIGKILL cannot leave an orphaned rclone writing to
// the same deterministic cache directory.
export const RCLONE_PDEATHSIG_PYTHON = [
  "import ctypes, os, signal, sys",
  "expected = int(sys.argv[1])",
  'ctypes.CDLL("libc.so.6").prctl(1, signal.SIGTERM)',
  "if os.getppid() != expected:",
  "    sys.exit(143)",
  'os.execvp("rclone", ["rclone", *sys.argv[2:]])',
].join("\n");

export const sandboxFilesExitCode = (
  exit: Exit.Exit<unknown, unknown>,
  unflushedShutdown: boolean,
): number => {
  if (unflushedShutdown) return 1;
  if (Exit.isSuccess(exit)) return 0;
  if (Cause.hasInterruptsOnly(exit.cause)) return 0;
  return 1;
};

const isGuardMountTarget = (candidate: string, directory: string, guardPrefix: string): boolean => {
  const normalizedDir = directory.length > 1 ? directory.replace(/\/+$/, "") : directory;
  const targetPrefix = `${normalizedDir}/${guardPrefix}`;
  if (!candidate.startsWith(targetPrefix)) return false;
  const rest = candidate.slice(targetPrefix.length);
  if (!rest.endsWith("/mount")) return false;
  const suffix = rest.slice(0, -"/mount".length);
  return suffix.length > 0 && !suffix.includes("/");
};

export const findOrphanRclonePids = (
  entries: ReadonlyArray<{ readonly pid: number; readonly cmdline: string }>,
  options: {
    readonly directory: string;
    readonly guardPrefix: string;
    readonly cacheDir?: string;
  },
): ReadonlyArray<number> => {
  const pids: Array<number> = [];
  for (const entry of entries) {
    const argv = entry.cmdline.split("\0").filter((arg) => arg.length > 0);
    if (argv.length < 4) continue;
    const bin = argv[0]!;
    const isRclone = bin === "rclone" || bin.endsWith("/rclone");
    if (!isRclone || argv[1] !== "mount") continue;
    if (!isGuardMountTarget(argv[3]!, options.directory, options.guardPrefix)) continue;
    if (options.cacheDir !== undefined) {
      let hasCacheDir = false;
      for (let i = 4; i < argv.length; i += 1) {
        if (argv[i] === `--cache-dir=${options.cacheDir}`) {
          hasCacheDir = true;
          break;
        }
        if (argv[i] === "--cache-dir" && argv[i + 1] === options.cacheDir) {
          hasCacheDir = true;
          break;
        }
      }
      if (!hasCacheDir) continue;
    }
    pids.push(entry.pid);
  }
  return pids;
};

export const findGuardFuseMounts = (
  procMounts: string,
  directory: string,
  guardPrefix: string,
): ReadonlyArray<string> => {
  const mounts: Array<string> = [];
  for (const line of procMounts.split("\n")) {
    if (line.length === 0) continue;
    const parts = line.split(" ");
    if (parts.length < 3 || !parts[2]!.startsWith("fuse")) continue;
    const candidate = parts[1]!
      .replaceAll("\\040", " ")
      .replaceAll("\\011", "\t")
      .replaceAll("\\012", "\n")
      .replaceAll("\\134", "\\");
    if (isGuardMountTarget(candidate, directory, guardPrefix)) {
      mounts.push(candidate);
    }
  }
  return mounts;
};

const openExclusiveLockDb = (lockPath: string): NodeSqlite.DatabaseSync => {
  const db = new NodeSqlite.DatabaseSync(lockPath);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

const closeExclusiveLockDb = (db: NodeSqlite.DatabaseSync): void => {
  try {
    db.exec("ROLLBACK");
  } catch {
    // Closing the connection releases the OS lock regardless.
  } finally {
    db.close();
  }
};

// OS-backed POSIX advisory lock via SQLite EXCLUSIVE transaction: serializes concurrent helpers
// targeting the same output path across processes and releases automatically if the holder crashes.
export const acquireWritableMountLock = Effect.fn("SandboxFiles.acquireWritableMountLock")(
  function* (mountPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const directory = paths.dirname(mountPath);
    yield* fs.makeDirectory(directory, { recursive: true });
    const lockPath = writableMountLockPath(paths, mountPath);
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => openExclusiveLockDb(lockPath),
        catch: (cause) =>
          new SandboxFilesMountLockError({
            path: mountPath,
            detail:
              cause instanceof Error
                ? `mount lock busy or unavailable (${lockPath}): ${cause.message}`
                : `mount lock busy or unavailable (${lockPath})`,
          }),
      }),
      (db) => Effect.sync(() => closeExclusiveLockDb(db)),
    );
    return lockPath;
  },
);

export const hasInvalidUtf8Filename = (rawEntries: ReadonlyArray<Uint8Array>): boolean => {
  for (const rawName of rawEntries) {
    try {
      strictUtf8Decoder.decode(rawName);
    } catch {
      return true;
    }
  }
  return false;
};

const validateRealDirUtf8Names = (absDir: string): boolean => {
  try {
    return !hasInvalidUtf8Filename(NodeFS.readdirSync(absDir, { encoding: "buffer" }));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return true;
    }
    return false;
  }
};

const collectRelativeFiles = Effect.fn("SandboxFiles.collectRelativeFiles")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const rootExists = yield* fs.exists(root);
  if (!rootExists) return [] as Array<{ readonly rel: string; readonly size: number | undefined }>;
  const files: Array<{ readonly rel: string; readonly size: number | undefined }> = [];
  const stack: Array<string> = [""];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir === "" ? root : paths.join(root, relDir);
    if (!validateRealDirUtf8Names(absDir)) {
      return yield* Effect.fail("invalid-utf8-filename" as const);
    }
    const entries = yield* fs.readDirectory(absDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as Array<string>),
      ),
    );
    for (const entry of entries) {
      const rel = relDir === "" ? entry : `${relDir}/${entry}`;
      const abs = paths.join(absDir, entry);
      const info = yield* fs.lstat(abs).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (!info) {
        if (entry.includes("\uFFFD")) {
          return yield* Effect.fail("invalid-utf8-filename" as const);
        }
        continue;
      }
      if (info.type === "Directory") {
        stack.push(rel);
      } else {
        files.push({
          rel,
          size: info.type === "File" ? Number(info.size) : undefined,
        });
      }
    }
  }
  return files;
});

const isValidDirtyDataFile = (
  meta: {
    readonly Size?: number | undefined;
    readonly Rs?: ReadonlyArray<{ readonly Pos: number; readonly Size: number }> | null | undefined;
  },
  actualSize: number | undefined,
): boolean => {
  if (actualSize === undefined || !Number.isSafeInteger(actualSize) || actualSize < 0) {
    return false;
  }
  if (meta.Size === undefined || !Number.isSafeInteger(meta.Size) || meta.Size < 0) {
    return false;
  }
  // rclone's reload replaces recorded `Size` with the backing file's actual `st_size`; valid
  // files retain their full logical length, so any size mismatch risks truncating R2.
  if (actualSize !== meta.Size) {
    return false;
  }
  if (meta.Rs === undefined) {
    return false;
  }
  if (meta.Size === 0) {
    if (meta.Rs === null || meta.Rs.length === 0) return true;
    return meta.Rs.every((range) => range.Pos === 0 && range.Size === 0);
  }
  if (meta.Rs === null || meta.Rs.length === 0) {
    return false;
  }
  // Require cached ranges to completely cover `[0, meta.Size)` with no gaps: rclone's reload
  // ignores remote lookup errors and can upload incomplete sparse files with missing bytes.
  const ranges: Array<{ readonly pos: number; readonly end: number }> = [];
  for (const range of meta.Rs) {
    if (
      !Number.isSafeInteger(range.Pos) ||
      !Number.isSafeInteger(range.Size) ||
      range.Pos < 0 ||
      range.Size < 0
    ) {
      return false;
    }
    const end = range.Pos + range.Size;
    if (!Number.isSafeInteger(end) || end > meta.Size) {
      return false;
    }
    if (range.Size > 0) {
      ranges.push({ pos: range.Pos, end });
    }
  }
  ranges.sort((a, b) => a.pos - b.pos);
  let covered = 0;
  for (const range of ranges) {
    if (range.pos > covered) return false;
    if (range.end > covered) covered = range.end;
  }
  return covered === meta.Size;
};

interface DetailedWritableCacheState {
  readonly state: WritableCacheState;
  readonly dirtySizes: ReadonlyMap<string, number>;
  readonly cleanMetaSizes: ReadonlyMap<string, number | undefined>;
}

const inspectWritableCacheDirDetailed = Effect.fn("SandboxFiles.inspectWritableCacheDirDetailed")(
  function* (
    cacheDir: string,
  ): Effect.fn.Return<DetailedWritableCacheState, never, FileSystem.FileSystem | Path.Path> {
    const paths = yield* Path.Path;
    return yield* Effect.gen(function* () {
      const metaRoot = paths.join(cacheDir, "vfsMeta");
      const dataRoot = paths.join(cacheDir, "vfs");
      const metaFiles = yield* collectRelativeFiles(metaRoot);
      const dataFiles = yield* collectRelativeFiles(dataRoot);
      const validDirty = new Map<
        string,
        {
          readonly Size?: number | undefined;
          readonly Rs?:
            | ReadonlyArray<{ readonly Pos: number; readonly Size: number }>
            | null
            | undefined;
        }
      >();
      const cleanMetaSizes = new Map<string, number | undefined>();
      const validMeta = new Set<string>();
      const corrupt = new Set<string>();
      for (const { rel } of metaFiles) {
        const raw = yield* readStrictUtf8File(paths.join(metaRoot, rel));
        if (raw === undefined) {
          corrupt.add(rel);
          continue;
        }
        const parsed = parseStrictVfsMeta(raw);
        if (parsed === undefined) {
          corrupt.add(rel);
        } else {
          validMeta.add(rel);
          if (parsed.Dirty) {
            validDirty.set(rel, parsed);
          } else {
            cleanMetaSizes.set(rel, parsed.Size);
          }
        }
      }
      const dataFileSizes = new Map(dataFiles.map((entry) => [entry.rel, entry.size]));
      for (const { rel } of dataFiles) {
        if (!validMeta.has(rel)) {
          corrupt.add(rel);
        }
      }
      const dirtySizes = new Map<string, number>();
      for (const [rel, meta] of validDirty) {
        const actualSize = dataFileSizes.get(rel);
        if (!dataFileSizes.has(rel) || !isValidDirtyDataFile(meta, actualSize)) {
          corrupt.add(rel);
        } else {
          dirtySizes.set(rel, actualSize!);
        }
      }
      if (corrupt.size > 0) {
        return {
          state: {
            status: "corrupt",
            clean: false,
            dirtyFiles: [...new Set([...corrupt, ...validDirty.keys()])].toSorted(),
          },
          dirtySizes,
          cleanMetaSizes,
        } satisfies DetailedWritableCacheState;
      }
      if (validDirty.size > 0) {
        return {
          state: {
            status: "dirty",
            clean: false,
            dirtyFiles: [...validDirty.keys()].toSorted(),
          },
          dirtySizes,
          cleanMetaSizes,
        } satisfies DetailedWritableCacheState;
      }
      return {
        state: { status: "clean", clean: true },
        dirtySizes,
        cleanMetaSizes,
      } satisfies DetailedWritableCacheState;
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed({
          state: {
            status: "corrupt",
            clean: false,
            dirtyFiles: ["<unreadable-cache>"],
          },
          dirtySizes: new Map<string, number>(),
          cleanMetaSizes: new Map<string, number | undefined>(),
        } satisfies DetailedWritableCacheState),
      ),
    );
  },
);

// rclone's VFS full cache writes data under `<cacheDir>/vfs/...` and JSON metadata with
// `Dirty: true` under `<cacheDir>/vfsMeta/...` until upload completes (`Dirty: false`).
// Distinguish recoverable valid `Dirty: true` entries from corrupt/orphan/truncated/incomplete files.
export const inspectWritableCacheDir = Effect.fn("SandboxFiles.inspectWritableCacheDir")(function* (
  cacheDir: string,
): Effect.fn.Return<WritableCacheState, never, FileSystem.FileSystem | Path.Path> {
  return (yield* inspectWritableCacheDirDetailed(cacheDir)).state;
});

export const waitForWritableCacheClean = Effect.fn("SandboxFiles.waitForWritableCacheClean")(
  function* (
    cacheDir: string,
    mountPath: string,
    options?: {
      readonly pollInterval?: Duration.Input;
      readonly timeout?: Duration.Input;
      readonly requiredCleanPolls?: number;
      readonly onPoll?: (state: WritableCacheState) => Effect.Effect<void>;
    },
  ) {
    const pollInterval = Duration.fromInputUnsafe(
      options?.pollInterval ?? WRITABLE_CACHE_FLUSH_POLL,
    );
    const timeout = Duration.fromInputUnsafe(options?.timeout ?? WRITABLE_CACHE_FLUSH_TIMEOUT);
    const requiredCleanPolls = options?.requiredCleanPolls ?? WRITABLE_CACHE_CLEAN_POLLS;
    const pollMs = Math.max(1, Duration.toMillis(pollInterval));
    const deadline = (yield* Clock.currentTimeMillis) + Math.max(0, Duration.toMillis(timeout));
    let consecutiveClean = 0;

    for (;;) {
      const state = yield* inspectWritableCacheDir(cacheDir);
      if (options?.onPoll) {
        yield* options.onPoll(state);
      }
      if (state.clean) {
        consecutiveClean += 1;
        if (consecutiveClean >= requiredCleanPolls) {
          return state;
        }
      } else {
        consecutiveClean = 0;
      }
      const now = yield* Clock.currentTimeMillis;
      if (now >= deadline) {
        if (!state.clean) {
          yield* Effect.logWarning("Timed out waiting for sandbox output writeback to finish", {
            mount: mountPath,
            cacheDir,
            status: state.status,
            dirtyFiles: state.dirtyFiles,
          });
        }
        return state;
      }
      yield* Effect.sleep(Duration.millis(Math.min(pollMs, deadline - now)));
    }
  },
);

const writeRecoveryMarkerAtomically = Effect.fn("SandboxFiles.writeRecoveryMarker")(function* (
  mountPath: string,
  recoveryParentDir: string,
  kind: WritableRecoveryKind,
  recovery: string,
  dirtyFiles: ReadonlyArray<string>,
  now: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const marker = writableRecoveryMarkerFor(paths, mountPath, kind, recoveryParentDir);
  const payload = yield* encodeRecoveryMarker({
    mount: mountPath,
    recovery,
    dirtyFiles,
    recordedAtMs: now,
  });
  const tmpMarker = `${marker}.tmp-${now}`;
  yield* fs.writeFileString(tmpMarker, payload);
  yield* fs
    .rename(tmpMarker, marker)
    .pipe(Effect.onError(() => fs.remove(tmpMarker).pipe(Effect.ignore)));
  return marker;
});

const quarantineCorruptCacheDir = Effect.fn("SandboxFiles.quarantineCorruptCacheDir")(function* (
  cacheDir: string,
  mountPath: string,
  recoveryParentDir: string,
  dirtyFiles: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const recovery = paths.join(
    recoveryParentDir,
    `.dirty-cache-recovery-${now}-${paths.basename(cacheDir)}`,
  );
  // Persist the recovery marker BEFORE moving the cache so ENOSPC or a crash can never leave
  // an absent cache directory without a recovery barrier. If writing the marker fails, leave
  // the original cache directory untouched so the next startup still detects the corruption.
  const markerResult = yield* writeRecoveryMarkerAtomically(
    mountPath,
    recoveryParentDir,
    "cache",
    recovery,
    dirtyFiles,
    now,
  ).pipe(Effect.result);
  if (markerResult._tag === "Failure") {
    yield* Effect.logError(
      "Failed to persist recovery marker; leaving corrupt sandbox output cache intact in place",
      {
        mount: mountPath,
        cacheDir,
        dirtyFiles,
      },
    );
    return {
      preservedPath: cacheDir,
      marker: writableRecoveryMarkerFor(paths, mountPath, "cache", recoveryParentDir),
      markerWritten: false as const,
    };
  }
  const marker = markerResult.success;
  const preservedPath = yield* fs.rename(cacheDir, recovery).pipe(
    Effect.as(recovery),
    Effect.orElseSucceed(() => cacheDir),
  );
  if (preservedPath !== recovery) {
    yield* writeRecoveryMarkerAtomically(
      mountPath,
      recoveryParentDir,
      "cache",
      preservedPath,
      dirtyFiles,
      now,
    ).pipe(Effect.ignore);
  }
  yield* Effect.logError("Quarantined unreadable or unconfirmed sandbox output cache", {
    mount: mountPath,
    recovery: preservedPath,
    marker,
    dirtyFiles,
  });
  return { preservedPath, marker, markerWritten: true as const };
});

export const cleanupGuardTarget = Effect.fn("SandboxFiles.cleanupGuardTarget")(function* (
  guardDir: string,
  mountTarget: string,
  mountPath: string,
  recoveryParentDir: string,
  options?: { readonly writeRecoveryMarker?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const entries = yield* fs.readDirectory(mountTarget).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as Array<string>),
    ),
    Effect.orElseSucceed(() => ["<unreadable-guard-target>"] as Array<string>),
  );
  if (entries.length === 0) {
    yield* fs.remove(guardDir, { recursive: true }).pipe(Effect.ignore);
    return { preserved: false as const };
  }
  // Never recursively delete unexpected files found inside an unmounted guard target.
  const now = yield* Clock.currentTimeMillis;
  const recovery = paths.join(
    recoveryParentDir,
    `.local-recovery-${now}-${paths.basename(mountPath)}`,
  );
  const writeMarker = options?.writeRecoveryMarker ?? true;
  const canRename = writeMarker
    ? (yield* writeRecoveryMarkerAtomically(
        mountPath,
        recoveryParentDir,
        "guard",
        recovery,
        entries,
        now,
      ).pipe(Effect.result))._tag === "Success"
    : true;
  const preservedPath = canRename
    ? yield* fs.rename(mountTarget, recovery).pipe(
        Effect.as(recovery),
        Effect.orElseSucceed(() => mountTarget),
      )
    : mountTarget;
  if (writeMarker && canRename && preservedPath !== recovery) {
    yield* writeRecoveryMarkerAtomically(
      mountPath,
      recoveryParentDir,
      "guard",
      preservedPath,
      entries,
      now,
    ).pipe(Effect.ignore);
  }
  if (preservedPath === recovery) {
    yield* fs.remove(guardDir, { recursive: true }).pipe(Effect.ignore);
  }
  yield* Effect.logError(
    "Preserved unexpected local files found in unmounted sandbox guard directory",
    {
      mount: mountPath,
      recovery: preservedPath,
      entries,
    },
  );
  return { preserved: true as const, recovery: preservedPath, entries };
});

const reclaimReplayStagingDirs = Effect.fn("SandboxFiles.reclaimReplayStagingDirs")(function* (
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const stagePrefix = writableReplayStagePrefixFor(paths, mountPath);
  const entries = yield* fs.readDirectory(recoveryParentDir).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as Array<string>),
    ),
    Effect.orElseSucceed(() => [] as Array<string>),
  );
  for (const entry of entries) {
    if (!entry.startsWith(stagePrefix)) continue;
    yield* fs.remove(paths.join(recoveryParentDir, entry), { recursive: true }).pipe(Effect.ignore);
  }
});

const retireReplayBackupDir = Effect.fn("SandboxFiles.retireReplayBackupDir")(function* (
  replayBackupDir: string,
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const exists = yield* fs.exists(replayBackupDir).pipe(Effect.result);
  if (exists._tag === "Failure") return false;
  if (!exists.success) return true;
  const now = yield* Clock.currentTimeMillis;
  const retiredPath = paths.join(
    recoveryParentDir,
    `${writableReplayStagePrefixFor(paths, mountPath)}${now}-retire`,
  );
  const renamed = yield* fs.rename(replayBackupDir, retiredPath).pipe(Effect.result);
  if (renamed._tag === "Failure") {
    const stillExists = yield* fs.exists(replayBackupDir).pipe(Effect.orElseSucceed(() => true));
    return !stillExists;
  }
  yield* fs.remove(retiredPath, { recursive: true }).pipe(Effect.ignore);
  return true;
});

const persistConfirmedReplayEntry = Effect.fn("SandboxFiles.persistConfirmedReplayEntry")(
  function* (
    replayBackupDir: string,
    rel: string,
    expectedSize: number,
    mountPath: string,
    recoveryParentDir: string,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const backupMetaPath = paths.join(replayBackupDir, "vfsMeta", rel);
    const metaExists = yield* fs.exists(backupMetaPath).pipe(Effect.result);
    if (metaExists._tag === "Failure") return false;
    if (!metaExists.success) return true;
    const payloadResult = yield* encodeConfirmedVfsMeta({
      Size: expectedSize,
      Rs: null,
      Dirty: false,
    }).pipe(Effect.result);
    if (payloadResult._tag === "Failure") return false;
    const now = yield* Clock.currentTimeMillis;
    const tmpPath = paths.join(
      recoveryParentDir,
      `${writableReplayStagePrefixFor(paths, mountPath)}${now}-confirm.json`,
    );
    const persisted = yield* fs.writeFileString(tmpPath, payloadResult.success).pipe(
      Effect.andThen(fs.rename(tmpPath, backupMetaPath)),
      Effect.onError(() => fs.remove(tmpPath).pipe(Effect.ignore)),
      Effect.result,
    );
    if (persisted._tag === "Failure") return false;
    yield* fs.remove(paths.join(replayBackupDir, "vfs", rel)).pipe(Effect.ignore);
    return true;
  },
);

const COMPARE_CHUNK_BYTES = 256 * 1024;

const readChunk = Effect.fn("SandboxFiles.readChunk")(function* (
  file: FileSystem.File,
  buffer: Uint8Array,
) {
  let filled = 0;
  while (filled < buffer.length) {
    const view = filled === 0 ? buffer : buffer.subarray(filled);
    const bytesRead = yield* file.read(view);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled;
});

const filesHaveIdenticalBytes = Effect.fn("SandboxFiles.filesHaveIdenticalBytes")(function* (
  firstPath: string,
  secondPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const [firstInfo, secondInfo] = yield* Effect.all([fs.stat(firstPath), fs.stat(secondPath)]);
      if (firstInfo.type !== "File" || secondInfo.type !== "File") return false;
      if (firstInfo.size !== secondInfo.size) return false;
      if (Number(firstInfo.size) === 0) return true;

      const firstFile = yield* fs.open(firstPath, { flag: "r" });
      const secondFile = yield* fs.open(secondPath, { flag: "r" });
      const firstBuf = new Uint8Array(COMPARE_CHUNK_BYTES);
      const secondBuf = new Uint8Array(COMPARE_CHUNK_BYTES);
      for (;;) {
        const [n1, n2] = yield* Effect.all([
          readChunk(firstFile, firstBuf),
          readChunk(secondFile, secondBuf),
        ]);
        if (n1 !== n2) return false;
        if (n1 === 0) return true;
        for (let i = 0; i < n1; i += 1) {
          if (firstBuf[i] !== secondBuf[i]) return false;
        }
      }
    }),
  ).pipe(Effect.orElseSucceed(() => false));
});

// Keep a healthy recovering mount alive across polling deadlines until rclone finishes flushing
// pre-existing dirty entries, then invoke `onClean`. Durably confirm every expected dirty entry in
// the replay backup once rclone records valid `Dirty: false` metadata, and atomically retire the
// backup before `onClean` (failing closed if retirement fails).
export const runWritableRecoveryWatcher = Effect.fn("SandboxFiles.runWritableRecoveryWatcher")(
  function* (input: {
    readonly cacheDir: string;
    readonly mountPath: string;
    readonly recoveryParentDir?: string;
    readonly expectedDirtySizes?: ReadonlyMap<string, number>;
    readonly replayBackupDir?: string;
    readonly pollInterval?: Duration.Input;
    readonly requiredCleanPolls?: number;
    readonly isHealthy: () => Effect.Effect<boolean>;
    readonly onClean: () => Effect.Effect<void>;
    readonly onCorrupt: (dirtyFiles: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly onPoll?: (state: WritableCacheState) => Effect.Effect<void>;
  }) {
    const paths = yield* Path.Path;
    const recoveryParentDir =
      input.recoveryParentDir ??
      (input.replayBackupDir !== undefined
        ? paths.dirname(input.replayBackupDir)
        : paths.dirname(input.mountPath));
    const pollInterval = Duration.fromInputUnsafe(input.pollInterval ?? WRITABLE_CACHE_FLUSH_POLL);
    const requiredCleanPolls = input.requiredCleanPolls ?? WRITABLE_CACHE_CLEAN_POLLS;
    const confirmedUploaded = new Set<string>();
    let consecutiveClean = 0;
    for (;;) {
      if (!(yield* input.isHealthy())) {
        return { outcome: "unhealthy" as const };
      }
      const detailed = yield* inspectWritableCacheDirDetailed(input.cacheDir);
      const { state } = detailed;
      if (state.status === "corrupt") {
        if (input.onPoll) {
          yield* input.onPoll(state);
        }
        yield* input.onCorrupt(state.dirtyFiles);
        return { outcome: "corrupt" as const, dirtyFiles: state.dirtyFiles };
      }
      if (input.expectedDirtySizes !== undefined) {
        const missing: Array<string> = [];
        for (const [rel, expectedSize] of input.expectedDirtySizes) {
          if (confirmedUploaded.has(rel)) continue;
          if (detailed.dirtySizes.get(rel) === expectedSize) continue;
          if (detailed.cleanMetaSizes.get(rel) === expectedSize) {
            if (input.replayBackupDir !== undefined) {
              const persisted = yield* persistConfirmedReplayEntry(
                input.replayBackupDir,
                rel,
                expectedSize,
                input.mountPath,
                recoveryParentDir,
              );
              if (!persisted) {
                if (input.onPoll) {
                  yield* input.onPoll(state);
                }
                yield* input.onCorrupt([rel]);
                return { outcome: "corrupt" as const, dirtyFiles: [rel] };
              }
            }
            confirmedUploaded.add(rel);
            continue;
          }
          missing.push(rel);
        }
        if (missing.length > 0) {
          if (input.onPoll) {
            yield* input.onPoll(state);
          }
          yield* input.onCorrupt(missing);
          return { outcome: "corrupt" as const, dirtyFiles: missing };
        }
      }
      if (input.onPoll) {
        yield* input.onPoll(state);
      }
      const allConfirmed =
        input.expectedDirtySizes === undefined ||
        confirmedUploaded.size === input.expectedDirtySizes.size;
      if (state.clean && allConfirmed) {
        consecutiveClean += 1;
        if (consecutiveClean >= requiredCleanPolls) {
          if (!(yield* input.isHealthy())) {
            return { outcome: "unhealthy" as const };
          }
          if (input.replayBackupDir !== undefined) {
            const retired = yield* retireReplayBackupDir(
              input.replayBackupDir,
              input.mountPath,
              recoveryParentDir,
            );
            if (!retired) {
              yield* input.onCorrupt(["<replay-backup-retirement-failed>"]);
              return {
                outcome: "corrupt" as const,
                dirtyFiles: ["<replay-backup-retirement-failed>"],
              };
            }
          }
          yield* input.onClean();
          return { outcome: "published" as const };
        }
      } else {
        consecutiveClean = 0;
      }
      yield* Effect.sleep(pollInterval);
    }
  },
);

const findResidualGuardFiles = Effect.fn("SandboxFiles.findResidualGuardFiles")(function* (
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const guardPrefix = writableGuardPrefixFor(paths, mountPath);
  const parentEntries = yield* fs.readDirectory(recoveryParentDir).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as Array<string>),
    ),
  );
  for (const entry of parentEntries) {
    if (!entry.startsWith(guardPrefix)) continue;
    const guardDir = paths.join(recoveryParentDir, entry);
    const guardMount = paths.join(guardDir, "mount");
    const residual = yield* fs.readDirectory(guardMount).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as Array<string>),
      ),
      Effect.orElseSucceed(() => ["<unreadable-guard-target>"] as Array<string>),
    );
    if (residual.length > 0) {
      return { guardMount, residual } as const;
    }
  }
  return undefined;
});

const alternateOwnerForLegacyMarker = (
  paths: Path.Path,
  mountPath: string,
  kind: "legacy" | "previous-cache" | "previous-guard",
): string | undefined => {
  const dir = paths.dirname(mountPath);
  if (dir === SANDBOX_FILES_ROOT) return undefined;
  const base = paths.basename(mountPath);
  let alternateBase: string | undefined;
  if (kind === "legacy") {
    if (base.startsWith("cache-")) {
      alternateBase = base.slice("cache-".length);
    } else if (base.startsWith("guard-")) {
      alternateBase = base.slice("guard-".length);
    }
  } else if (kind === "previous-cache") {
    alternateBase = `cache-${base}`;
  } else {
    alternateBase = `guard-${base}`;
  }
  if (alternateBase === undefined || !PROJECT_SLUG_PATTERN.test(alternateBase)) {
    return undefined;
  }
  return paths.join(dir, alternateBase);
};

const findBlockingRecoveryMarker = Effect.fn("SandboxFiles.findBlockingRecoveryMarker")(function* (
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const currentMarkers = [
    writableRecoveryMarkerFor(paths, mountPath, "cache", recoveryParentDir),
    writableRecoveryMarkerFor(paths, mountPath, "guard", recoveryParentDir),
  ];
  for (const marker of currentMarkers) {
    if (yield* fs.exists(marker)) {
      return marker;
    }
  }
  const legacyCandidates: ReadonlyArray<{
    readonly marker: string;
    readonly kind: "legacy" | "previous-cache" | "previous-guard";
  }> = [
    { marker: legacyRecoveryMarkerFor(paths, mountPath, recoveryParentDir), kind: "legacy" },
    {
      marker: previousKindRecoveryMarkerFor(paths, mountPath, "cache", recoveryParentDir),
      kind: "previous-cache",
    },
    {
      marker: previousKindRecoveryMarkerFor(paths, mountPath, "guard", recoveryParentDir),
      kind: "previous-guard",
    },
  ];
  for (const { marker, kind } of legacyCandidates) {
    if (!(yield* fs.exists(marker))) continue;
    const alternateOwner = alternateOwnerForLegacyMarker(paths, mountPath, kind);
    if (alternateOwner === undefined) {
      return marker;
    }
    const raw = yield* readStrictUtf8File(marker);
    if (raw === undefined) {
      return marker;
    }
    const recordedMount = parseStrictRecoveryMarkerMount(raw);
    if (recordedMount !== alternateOwner) {
      return marker;
    }
  }
  return undefined;
});

type ReplayBackupStatus =
  | { readonly status: "none" }
  | { readonly status: "confirmed" }
  | {
      readonly status: "pending";
      readonly dirtySizes: ReadonlyMap<string, number>;
      readonly newlyConfirmed: ReadonlyArray<{ readonly rel: string; readonly size: number }>;
    }
  | { readonly status: "corrupt"; readonly files: ReadonlyArray<string> }
  | { readonly status: "missing"; readonly files: ReadonlyArray<string> };

const checkReplayBackupAgainstCache = Effect.fn("SandboxFiles.checkReplayBackupAgainstCache")(
  function* (replayBackupDir: string, cacheDetailed: DetailedWritableCacheState) {
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.gen(function* () {
      if (!(yield* fs.exists(replayBackupDir))) {
        return { status: "none" } satisfies ReplayBackupStatus;
      }
      const backupDetailed = yield* inspectWritableCacheDirDetailed(replayBackupDir);
      if (backupDetailed.state.status === "corrupt") {
        return {
          status: "corrupt",
          files: backupDetailed.state.dirtyFiles,
        } satisfies ReplayBackupStatus;
      }
      if (backupDetailed.state.status === "clean") {
        return { status: "confirmed" } satisfies ReplayBackupStatus;
      }
      const missing: Array<string> = [];
      const newlyConfirmed: Array<{ readonly rel: string; readonly size: number }> = [];
      let hasPending = false;
      for (const [rel, expectedSize] of backupDetailed.dirtySizes) {
        if (cacheDetailed.dirtySizes.get(rel) === expectedSize) {
          hasPending = true;
        } else if (cacheDetailed.cleanMetaSizes.get(rel) === expectedSize) {
          newlyConfirmed.push({ rel, size: expectedSize });
        } else {
          missing.push(rel);
        }
      }
      if (missing.length > 0) {
        return { status: "missing", files: missing.toSorted() } satisfies ReplayBackupStatus;
      }
      if (hasPending) {
        return {
          status: "pending",
          dirtySizes: backupDetailed.dirtySizes,
          newlyConfirmed,
        } satisfies ReplayBackupStatus;
      }
      return { status: "confirmed" } satisfies ReplayBackupStatus;
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed({
          status: "corrupt",
          files: ["<unreadable-replay-backup>"],
        } satisfies ReplayBackupStatus),
      ),
    );
  },
);

const snapshotDirtyFilesForReplay = Effect.fn("SandboxFiles.snapshotDirtyFilesForReplay")(
  function* (
    cacheDir: string,
    replayBackupDir: string,
    mountPath: string,
    recoveryParentDir: string,
    dirtySizes: ReadonlyMap<string, number>,
    existingBackupSizes?: ReadonlyMap<string, number>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const entriesToCopy: Array<{
      readonly rel: string;
      readonly copyData: boolean;
      readonly copyMeta: boolean;
    }> = [];
    for (const rel of dirtySizes.keys()) {
      let copyData = true;
      let copyMeta = true;
      if (existingBackupSizes !== undefined && existingBackupSizes.has(rel)) {
        const [dataSame, metaSame] = yield* Effect.all([
          filesHaveIdenticalBytes(
            paths.join(cacheDir, "vfs", rel),
            paths.join(replayBackupDir, "vfs", rel),
          ),
          filesHaveIdenticalBytes(
            paths.join(cacheDir, "vfsMeta", rel),
            paths.join(replayBackupDir, "vfsMeta", rel),
          ),
        ]);
        copyData = !dataSame;
        copyMeta = !metaSame;
      }
      if (copyData || copyMeta) {
        entriesToCopy.push({ rel, copyData, copyMeta });
      }
    }
    if (existingBackupSizes !== undefined && entriesToCopy.length === 0) {
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    const stageDir = paths.join(
      recoveryParentDir,
      `${writableReplayStagePrefixFor(paths, mountPath)}${now}`,
    );
    yield* fs.makeDirectory(stageDir, { recursive: true });
    yield* Effect.gen(function* () {
      for (const entry of entriesToCopy) {
        if (entry.copyData) {
          const srcData = paths.join(cacheDir, "vfs", entry.rel);
          const dstData = paths.join(stageDir, "vfs", entry.rel);
          yield* fs.makeDirectory(paths.dirname(dstData), { recursive: true });
          yield* fs.copyFile(srcData, dstData);
        }
        if (entry.copyMeta) {
          const srcMeta = paths.join(cacheDir, "vfsMeta", entry.rel);
          const dstMeta = paths.join(stageDir, "vfsMeta", entry.rel);
          yield* fs.makeDirectory(paths.dirname(dstMeta), { recursive: true });
          yield* fs.copyFile(srcMeta, dstMeta);
        }
      }
      if (existingBackupSizes === undefined) {
        yield* fs.rename(stageDir, replayBackupDir);
      } else {
        for (const entry of entriesToCopy) {
          if (entry.copyData) {
            const dstData = paths.join(replayBackupDir, "vfs", entry.rel);
            yield* fs.makeDirectory(paths.dirname(dstData), { recursive: true });
            yield* fs.rename(paths.join(stageDir, "vfs", entry.rel), dstData);
          }
          if (entry.copyMeta) {
            const dstMeta = paths.join(replayBackupDir, "vfsMeta", entry.rel);
            yield* fs.makeDirectory(paths.dirname(dstMeta), { recursive: true });
            yield* fs.rename(paths.join(stageDir, "vfsMeta", entry.rel), dstMeta);
          }
        }
        yield* fs.remove(stageDir, { recursive: true }).pipe(Effect.ignore);
      }
    }).pipe(Effect.onError(() => fs.remove(stageDir, { recursive: true }).pipe(Effect.ignore)));
  },
);

const quarantineReplayFailure = Effect.fn("SandboxFiles.quarantineReplayFailure")(function* (
  cacheDir: string,
  replayBackupDir: string,
  mountPath: string,
  recoveryParentDir: string,
  dirtyFiles: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const hasBackup = yield* fs.exists(replayBackupDir).pipe(Effect.orElseSucceed(() => false));
  if (hasBackup) {
    const quarantined = yield* quarantineCorruptCacheDir(
      replayBackupDir,
      mountPath,
      recoveryParentDir,
      dirtyFiles,
    );
    const hasCache = yield* fs.exists(cacheDir).pipe(Effect.orElseSucceed(() => false));
    if (quarantined.preservedPath !== replayBackupDir && hasCache) {
      yield* fs
        .rename(cacheDir, paths.join(quarantined.preservedPath, "corrupt-cache"))
        .pipe(Effect.ignore);
    }
    return quarantined;
  }
  return yield* quarantineCorruptCacheDir(cacheDir, mountPath, recoveryParentDir, dirtyFiles);
});

export const inspectWritablePendingState = Effect.fn("SandboxFiles.inspectWritablePendingState")(
  function* (
    cacheDir: string,
    mountPath: string,
    recoveryParentDir: string,
  ): Effect.fn.Return<MountReleaseStatus, never, FileSystem.FileSystem | Path.Path> {
    const paths = yield* Path.Path;
    return yield* Effect.gen(function* () {
      if ((yield* findBlockingRecoveryMarker(mountPath, recoveryParentDir)) !== undefined) {
        return "corrupt" as const;
      }
      if ((yield* findResidualGuardFiles(mountPath, recoveryParentDir)) !== undefined) {
        return "corrupt" as const;
      }
      const cacheDetailed = yield* inspectWritableCacheDirDetailed(cacheDir);
      const replayBackupDir = writableReplayBackupDirFor(paths, mountPath, recoveryParentDir);
      const backupCheck = yield* checkReplayBackupAgainstCache(replayBackupDir, cacheDetailed);
      if (backupCheck.status === "corrupt" || backupCheck.status === "missing") {
        return "corrupt" as const;
      }
      return cacheDetailed.state.status;
    }).pipe(Effect.catchCause(() => Effect.succeed<MountReleaseStatus>("corrupt")));
  },
);

export const prepareWritableCacheDir = Effect.fn("SandboxFiles.prepareWritableCacheDir")(function* (
  cacheDir: string,
  mountPath: string,
  recoveryParentDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const marker = yield* findBlockingRecoveryMarker(mountPath, recoveryParentDir);
  if (marker !== undefined) {
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Unreconciled recovery marker exists at ${marker}; reconcile preserved files before remounting`,
      fatal: true,
    });
  }
  // Check for residual mount-specific guard directories left behind if a prior cleanup could
  // not write a recovery marker (e.g. ENOSPC) or crashed with unexpected local files inside.
  const residualGuard = yield* findResidualGuardFiles(mountPath, recoveryParentDir);
  if (residualGuard !== undefined) {
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Unreconciled local files remain in residual guard target ${residualGuard.guardMount} (${residualGuard.residual.join(", ")})`,
      fatal: true,
    });
  }
  // Reclaim abandoned mount-specific staging/retirement directories left by a prior hard crash
  // under the exclusive mount lock so leaked payloads cannot exhaust disk before a new snapshot.
  yield* reclaimReplayStagingDirs(mountPath, recoveryParentDir);

  const cacheDetailed = yield* inspectWritableCacheDirDetailed(cacheDir);
  const replayBackupDir = writableReplayBackupDirFor(paths, mountPath, recoveryParentDir);
  const backupCheck = yield* checkReplayBackupAgainstCache(replayBackupDir, cacheDetailed);
  if (backupCheck.status === "corrupt" || backupCheck.status === "missing") {
    const { preservedPath } = yield* quarantineReplayFailure(
      cacheDir,
      replayBackupDir,
      mountPath,
      recoveryParentDir,
      backupCheck.files,
    );
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Pending dirty files vanished before upload confirmation; preserved backup at ${preservedPath}`,
      fatal: true,
    });
  }
  if (cacheDetailed.state.status === "corrupt") {
    const { preservedPath } = yield* quarantineReplayFailure(
      cacheDir,
      replayBackupDir,
      mountPath,
      recoveryParentDir,
      cacheDetailed.state.dirtyFiles,
    );
    return yield* new SandboxFilesRecoveryError({
      path: mountPath,
      detail: `Quarantined unconfirmed cache at ${preservedPath}; reconcile before remounting`,
      fatal: true,
    });
  }
  if (backupCheck.status === "pending") {
    for (const confirmed of backupCheck.newlyConfirmed) {
      const persisted = yield* persistConfirmedReplayEntry(
        replayBackupDir,
        confirmed.rel,
        confirmed.size,
        mountPath,
        recoveryParentDir,
      );
      if (!persisted) {
        return yield* new SandboxFilesRecoveryError({
          path: mountPath,
          detail: `Could not persist upload confirmation for ${confirmed.rel}; refusing replay until disk is writable`,
          fatal: false,
        });
      }
    }
  }
  if (backupCheck.status === "confirmed") {
    const retired = yield* retireReplayBackupDir(replayBackupDir, mountPath, recoveryParentDir);
    if (!retired) {
      return yield* new SandboxFilesRecoveryError({
        path: mountPath,
        detail: `Could not retire confirmed replay backup at ${replayBackupDir}`,
        fatal: true,
      });
    }
  }
  if (cacheDetailed.state.status === "dirty") {
    const snapshotResult = yield* snapshotDirtyFilesForReplay(
      cacheDir,
      replayBackupDir,
      mountPath,
      recoveryParentDir,
      cacheDetailed.dirtySizes,
      backupCheck.status === "pending" ? backupCheck.dirtySizes : undefined,
    ).pipe(Effect.result);
    if (snapshotResult._tag === "Failure") {
      return yield* new SandboxFilesRecoveryError({
        path: mountPath,
        detail: `Could not preserve independent backup of pending dirty cache before replay: ${String(snapshotResult.failure)}`,
        fatal: true,
      });
    }
    yield* fs.makeDirectory(cacheDir, { recursive: true });
    return {
      hadPendingDirty: true as const,
      expectedDirtySizes: cacheDetailed.dirtySizes,
    };
  }
  yield* fs.makeDirectory(cacheDir, { recursive: true });
  return {
    hadPendingDirty: false as const,
    expectedDirtySizes: new Map<string, number>() as ReadonlyMap<string, number>,
  };
});

export type FinalizeWritableCacheResult =
  | { readonly status: "clean"; readonly preserved: false }
  | {
      readonly status: "dirty";
      readonly preserved: true;
      readonly recovery: string;
      readonly dirtyFiles: ReadonlyArray<string>;
    }
  | {
      readonly status: "corrupt";
      readonly preserved: true;
      readonly recovery: string;
      readonly marker: string;
      readonly dirtyFiles: ReadonlyArray<string>;
    };

export const finalizeWritableCacheDir = Effect.fn("SandboxFiles.finalizeWritableCacheDir")(
  function* (
    cacheDir: string,
    mountPath: string,
    recoveryParentDir: string,
  ): Effect.fn.Return<FinalizeWritableCacheResult, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const cacheDetailed = yield* inspectWritableCacheDirDetailed(cacheDir);
    const replayBackupDir = writableReplayBackupDirFor(paths, mountPath, recoveryParentDir);
    const backupCheck = yield* checkReplayBackupAgainstCache(replayBackupDir, cacheDetailed);
    if (backupCheck.status === "corrupt" || backupCheck.status === "missing") {
      const { preservedPath, marker } = yield* quarantineReplayFailure(
        cacheDir,
        replayBackupDir,
        mountPath,
        recoveryParentDir,
        backupCheck.files,
      );
      return {
        status: "corrupt",
        preserved: true,
        recovery: preservedPath,
        marker,
        dirtyFiles: backupCheck.files,
      };
    }
    const { state } = cacheDetailed;
    if (state.status === "clean") {
      if (backupCheck.status === "confirmed") {
        const retired = yield* retireReplayBackupDir(replayBackupDir, mountPath, recoveryParentDir);
        if (!retired) {
          const { preservedPath, marker } = yield* quarantineReplayFailure(
            cacheDir,
            replayBackupDir,
            mountPath,
            recoveryParentDir,
            ["<replay-backup-retirement-failed>"],
          );
          return {
            status: "corrupt",
            preserved: true,
            recovery: preservedPath,
            marker,
            dirtyFiles: ["<replay-backup-retirement-failed>"],
          };
        }
      }
      yield* fs.remove(cacheDir, { recursive: true }).pipe(Effect.ignore);
      yield* reclaimReplayStagingDirs(mountPath, recoveryParentDir);
      return { status: "clean", preserved: false };
    }
    if (state.status === "dirty") {
      if (backupCheck.status === "pending") {
        for (const confirmed of backupCheck.newlyConfirmed) {
          const persisted = yield* persistConfirmedReplayEntry(
            replayBackupDir,
            confirmed.rel,
            confirmed.size,
            mountPath,
            recoveryParentDir,
          );
          if (!persisted) {
            yield* Effect.logWarning(
              "Could not persist upload confirmation during shutdown; deferring until next prepare",
              { mount: mountPath, file: confirmed.rel },
            );
          }
        }
      }
      // Keep the deterministic cache directory (and any replay backup) in place so the next rclone
      // instance resumes uploading valid complete Dirty: true items directly without serving stale reads.
      yield* Effect.logWarning(
        "Preserved dirty rclone VFS cache in place for automatic writeback resumption",
        { mount: mountPath, cacheDir, dirtyFiles: state.dirtyFiles },
      );
      return {
        status: "dirty",
        preserved: true,
        recovery: cacheDir,
        dirtyFiles: state.dirtyFiles,
      };
    }
    const { preservedPath, marker } = yield* quarantineReplayFailure(
      cacheDir,
      replayBackupDir,
      mountPath,
      recoveryParentDir,
      state.dirtyFiles,
    );
    return {
      status: "corrupt",
      preserved: true,
      recovery: preservedPath,
      marker,
      dirtyFiles: state.dirtyFiles,
    };
  },
);

export const parseFuseMountedFromProcMounts = (contents: string, mountPath: string): boolean => {
  const normalized = mountPath.length > 1 ? mountPath.replace(/\/+$/, "") : mountPath;
  for (const line of contents.split("\n")) {
    if (line.length === 0) continue;
    const parts = line.split(" ");
    if (parts.length < 3) continue;
    const candidate = parts[1]!
      .replaceAll("\\040", " ")
      .replaceAll("\\011", "\t")
      .replaceAll("\\012", "\n")
      .replaceAll("\\134", "\\");
    const normalizedCandidate = candidate.length > 1 ? candidate.replace(/\/+$/, "") : candidate;
    if (normalizedCandidate === normalized && parts[2]!.startsWith("fuse")) {
      return true;
    }
  }
  return false;
};

export class SandboxFilesCredentialsError extends Schema.TaggedError<SandboxFilesCredentialsError>()(
  "SandboxFilesCredentialsError",
  { detail: Schema.String, denied: Schema.Boolean },
) {}

export class SandboxFilesMountLockError extends Schema.TaggedError<SandboxFilesMountLockError>()(
  "SandboxFilesMountLockError",
  { path: Schema.String, detail: Schema.String },
) {}

export class SandboxFilesRecoveryError extends Schema.TaggedError<SandboxFilesRecoveryError>()(
  "SandboxFilesRecoveryError",
  { path: Schema.String, detail: Schema.String, fatal: Schema.Boolean },
) {}

export interface SandboxFilesConfig {
  readonly url: string;
  readonly token: string;
}

export function sandboxFilesConfigFromEnv(env: NodeJS.ProcessEnv): SandboxFilesConfig | undefined {
  const url = env.PLANA_PROJECT_FILES_URL?.trim().replace(/\/+$/, "");
  const token = env.PLANA_PROJECT_FILES_TOKEN?.trim();
  return url && token ? { url, token } : undefined;
}

export const toMountOptions = (
  mount: SandboxFilesMount,
  credentials: SandboxBackupCredentials,
): Cloudflare.R2.MountAnyBucketOptions => ({
  path: mount.path,
  mode: mount.mode,
  prefix: credentials.Prefix,
  credentials: {
    endpoint: credentials.Endpoint,
    bucketName: credentials.Bucket,
    region: "auto",
    accessKeyId: credentials.AccessKeyId,
    secretAccessKey: Redacted.make(credentials.SecretAccessKey),
    sessionToken: Redacted.make(credentials.Token),
  },
});

export const renewAtMs = (credentials: SandboxBackupCredentials) =>
  Date.parse(credentials.Expiration) - Duration.toMillis(RENEW_MARGIN);

const decodeCredentials = Schema.decodeUnknownEffect(SandboxBackupCredentials);

export const fetchSandboxFilesCredentials = Effect.fn("SandboxFiles.fetchCredentials")(function* (
  config: SandboxFilesConfig,
  mount: SandboxFilesMount,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const fail = (detail: string, denied = false) =>
    new SandboxFilesCredentialsError({ detail: `${mount.credentialsPath}: ${detail}`, denied });
  return yield* Effect.gen(function* () {
    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(`${config.url}${mount.credentialsPath}`).pipe(
          HttpClientRequest.bearerToken(config.token),
        ),
      )
      .pipe(Effect.mapError(() => fail("credentials request failed")));
    if (response.status === 401 || response.status === 403) {
      return yield* fail(`HTTP ${response.status}`, true);
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(`HTTP ${response.status}`);
    }
    const body = yield* response.json.pipe(
      Effect.mapError(() => fail("invalid credentials response")),
    );
    return yield* decodeCredentials(body).pipe(Effect.mapError(() => fail("malformed response")));
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.catchTags({ TimeoutError: () => Effect.fail(fail("credentials request timed out")) }),
  );
});

export type MountReleaseStatus = "clean" | "dirty" | "corrupt";

export interface SandboxFilesMountHandle {
  readonly path: string;
  readonly releaseStatus?: () => Effect.Effect<MountReleaseStatus>;
  readonly isHealthy?: () => Effect.Effect<boolean>;
  readonly awaitUnhealthy?: Effect.Effect<void>;
}

export interface SandboxFilesDeps {
  readonly mount: (
    options: Cloudflare.R2.MountAnyBucketOptions,
  ) => Effect.Effect<
    string | SandboxFilesMountHandle,
    Cloudflare.R2.MountError | SandboxFilesRecoveryError | PlatformError.PlatformError,
    Scope.Scope
  >;
  readonly fetchCredentials: (
    mount: SandboxFilesMount,
  ) => Effect.Effect<SandboxBackupCredentials, SandboxFilesCredentialsError>;
  readonly inspectPendingState?: (mount: SandboxFilesMount) => Effect.Effect<MountReleaseStatus>;
  readonly onUnflushedExit?: (
    mount: SandboxFilesMount,
    status: Exclude<MountReleaseStatus, "clean">,
  ) => Effect.Effect<void>;
}

export const superviseSandboxFilesMount = Effect.fn("SandboxFiles.superviseMount")(function* (
  deps: SandboxFilesDeps,
  mount: SandboxFilesMount,
) {
  let held:
    | {
        readonly scope: Scope.Closeable;
        readonly renewAt: number;
        readonly expiresAt: number;
        readonly releaseStatus?: () => Effect.Effect<MountReleaseStatus>;
        readonly isHealthy?: () => Effect.Effect<boolean>;
        readonly awaitUnhealthy?: Effect.Effect<void>;
      }
    | undefined;
  let pendingUnflushed: Exclude<MountReleaseStatus, "clean"> | undefined;
  const release = Effect.suspend(() => {
    const current = held;
    held = undefined;
    if (!current) return Effect.succeed<MountReleaseStatus>(pendingUnflushed ?? "clean");
    return Scope.close(current.scope, Exit.void).pipe(
      Effect.andThen(
        current.releaseStatus
          ? current.releaseStatus()
          : Effect.succeed<MountReleaseStatus>("clean"),
      ),
      Effect.tap((status) =>
        Effect.sync(() => {
          pendingUnflushed = status === "clean" ? undefined : status;
        }),
      ),
    );
  }).pipe(Effect.uninterruptible);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const released = yield* release;
      const status =
        released === "clean" && deps.inspectPendingState
          ? yield* deps.inspectPendingState(mount)
          : released;
      if (status !== "clean" && deps.onUnflushedExit) {
        yield* deps.onUnflushedExit(mount, status);
      }
    }),
  );

  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    const unhealthy = held?.isHealthy ? !(yield* held.isHealthy()) : false;
    if (unhealthy) {
      yield* Effect.logWarning(
        "Sandbox mount became unmounted unexpectedly; releasing to remount",
        {
          mount: mount.path,
        },
      );
      const status = yield* release;
      if (status === "corrupt") {
        return yield* new SandboxFilesRecoveryError({
          path: mount.path,
          detail: "Writable mount ended with corrupt or unconfirmed cache state",
          fatal: true,
        });
      }
    }
    if (!held || now >= held.renewAt) {
      const fetched = yield* deps.fetchCredentials(mount).pipe(Effect.result);
      if (fetched._tag === "Failure") {
        const { denied, detail } = fetched.failure;
        yield* Effect.logWarning("Sandbox files credentials unavailable", {
          mount: mount.path,
          denied,
          detail,
        });
        if (denied || (held && now >= held.expiresAt)) {
          const status = yield* release;
          if (status === "corrupt") {
            return yield* new SandboxFilesRecoveryError({
              path: mount.path,
              detail: "Writable mount ended with corrupt or unconfirmed cache state",
              fatal: true,
            });
          }
        }
      } else {
        // Always drain and release the previous mount before mounting a replacement, so sequential
        // writes never race across two independent caches. Recoverable dirty caches stay in place
        // and are resumed by the replacement rclone instance before publication.
        const status = yield* release;
        if (status === "corrupt") {
          return yield* new SandboxFilesRecoveryError({
            path: mount.path,
            detail: "Writable mount ended with corrupt or unconfirmed cache state",
            fatal: true,
          });
        }
        const scope = yield* Scope.make();
        const mounted = yield* deps.mount(toMountOptions(mount, fetched.success)).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
          Effect.result,
        );
        if (mounted._tag === "Failure") {
          const error = mounted.failure;
          if (error._tag === "SandboxFilesRecoveryError" && error.fatal) {
            return yield* error;
          }
          yield* Effect.logWarning("Sandbox files mount failed", {
            mount: mount.path,
            error: error._tag,
          });
        } else {
          const handle =
            typeof mounted.success === "string" ? { path: mounted.success } : mounted.success;
          held = {
            scope,
            renewAt: renewAtMs(fetched.success),
            expiresAt: Date.parse(fetched.success.Expiration),
            ...(handle.releaseStatus ? { releaseStatus: handle.releaseStatus } : {}),
            ...(handle.isHealthy ? { isHealthy: handle.isHealthy } : {}),
            ...(handle.awaitUnhealthy ? { awaitUnhealthy: handle.awaitUnhealthy } : {}),
          };
        }
      }
    }
    const tickSleep = Effect.sleep(TICK);
    if (held?.awaitUnhealthy) {
      yield* Effect.raceFirst(tickSleep, held.awaitUnhealthy);
    } else {
      yield* tickSleep;
    }
  }
});

export const runSandboxFiles = Effect.fn("SandboxFiles.run")(function* (
  deps: SandboxFilesDeps,
  project?: ProjectSlug,
) {
  const mounts = project === undefined ? SANDBOX_FILES_MOUNTS : [projectOutputsMount(project)];
  yield* Effect.forEach(
    mounts,
    (mount) => {
      const supervised = superviseSandboxFilesMount(deps, mount).pipe(Effect.scoped);
      // In single-project mode, propagate fatal recovery errors so the helper exits non-zero.
      // In default daemon mode, isolate fatal per-mount recovery/guard errors so healthy sibling
      // mounts stay active while the affected mount remains reserved as unavailable.
      if (project !== undefined) {
        return supervised;
      }
      return supervised.pipe(
        Effect.catchTags({
          SandboxFilesRecoveryError: (error) =>
            Effect.logError(
              "Sandbox mount halted pending recovery; keeping remaining mounts active",
              { mount: mount.path, mode: mount.mode, detail: error.detail },
            ).pipe(
              Effect.andThen(
                mount.mode === "read-write" && deps.onUnflushedExit
                  ? deps.onUnflushedExit(mount, "corrupt")
                  : Effect.void,
              ),
            ),
        }),
      );
    },
    { concurrency: "unbounded", discard: true },
  );
});
