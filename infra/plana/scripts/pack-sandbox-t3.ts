#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone operational script.
// Builds this checkout's `t3` server and packs it as sandbox-image/t3.tgz, the npm package the
// PlanaSandboxImage build installs, and bundles the organization-files mounts as
// sandbox-image/sandbox-files. Skips rebuilding when the content-hashed build stamp matches
// (pass --force to rebuild unconditionally).
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";

import { isRuntimeExternalCliDependency } from "../../../scripts/lib/cli-external-packages.ts";
import {
  decodeBuildStamp,
  encodeBuildStamp,
  isBuildStampMatch,
  SANDBOX_BUILD_INPUT_PATHS,
} from "../src/deployDriver.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
const serverDir = NodePath.join(repoRoot, "apps/server");
const contextArgIndex = process.argv.indexOf("--context");
const contextDir =
  contextArgIndex !== -1 && process.argv[contextArgIndex + 1]
    ? NodePath.resolve(process.argv[contextArgIndex + 1]!)
    : NodePath.join(import.meta.dirname, "../sandbox-image");
const tarball = NodePath.join(contextDir, "t3.tgz");
const sandboxFilesDir = NodePath.join(contextDir, "sandbox-files");
const stampPath = NodePath.join(import.meta.dirname, "../.alchemy/stamps/sandbox-t3.json");
const lockPath = NodePath.join(import.meta.dirname, "../.alchemy/stamps/sandbox-t3.lock");
const forceRebuild = process.argv.includes("--force");
const verifyOnly = process.argv.includes("--verify-only");

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
};

const sleepSync = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

// Serialize checkout-local builds and stamp publication so concurrent packs never hash
// another process's artifacts into the wrong build stamp.
const withSandboxPackLock = <T>(fn: () => T): T => {
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  const nowMs = () => DateTime.nowUnsafe().epochMilliseconds;
  const token = `${process.pid}:${nowMs()}:${NodeCrypto.randomBytes(6).toString("hex")}`;
  const deadline = nowMs() + 5 * 60_000;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = NodeFS.openSync(lockPath, "wx");
      try {
        NodeFS.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, token })}\n`);
      } finally {
        NodeFS.closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      try {
        const raw = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as { pid?: unknown };
        if (typeof raw.pid === "number" && !isPidAlive(raw.pid)) {
          NodeFS.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lockfile mid-write or disappeared; retry shortly.
      }
      if (nowMs() >= deadline) {
        throw new Error(`Timed out waiting for sandbox pack lock (${lockPath}).`, { cause: error });
      }
      sleepSync(200);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const current = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as { token?: unknown };
      if (current.token === token) {
        NodeFS.rmSync(lockPath, { force: true });
      }
    } catch {
      // Already removed.
    }
  }
};

const BUILD_INPUT_PATHS = SANDBOX_BUILD_INPUT_PATHS;

const sha256File = (filePath: string): string | null => {
  if (!NodeFS.existsSync(filePath)) return null;
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodeFS.readFileSync(filePath));
  return hash.digest("hex");
};

const sha256Dir = (dirPath: string): string | null => {
  if (!NodeFS.existsSync(dirPath)) return null;
  const files: Array<string> = [];
  const walk = (current: string) => {
    for (const entry of NodeFS.readdirSync(current, { withFileTypes: true })) {
      const full = NodePath.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(dirPath);
  if (files.length === 0) return null;
  files.sort();
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files) {
    hash.update(NodePath.relative(dirPath, file));
    hash.update("\0");
    hash.update(NodeFS.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
};

const computeInputsDigest = (version: string): string => {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`version:${version}\n`);
  const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  hash.update(`head:${head}\n`);
  const status = NodeChildProcess.execFileSync(
    "git",
    [
      "status",
      "--porcelain",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--",
      ...BUILD_INPUT_PATHS,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  hash.update(`status:${status}\n`);
  for (const line of status.split("\0")) {
    const relative = line.slice(3);
    if (!relative) continue;
    const full = NodePath.join(repoRoot, relative);
    if (NodeFS.existsSync(full) && NodeFS.statSync(full).isFile()) {
      hash.update(`dirty:${relative}:${sha256File(full)}\n`);
    }
  }
  return hash.digest("hex");
};

const serverManifest = JSON.parse(
  NodeFS.readFileSync(NodePath.join(serverDir, "package.json"), "utf8"),
) as { version: string; engines?: unknown; dependencies: Record<string, string> };
// T3 compares exact semvers. The same source release must use the same number in both artifacts.
const release =
  process.env.PLANA_RELEASE_NUMBER ??
  NodeChildProcess.execFileSync(
    "git",
    [
      "log",
      "-1",
      "--format=%ct",
      "--",
      "apps/server",
      "packages",
      "patches",
      "scripts/lib",
      "vite.config.ts",
      "infra/plana/scripts/pack-sandbox-t3.ts",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ":(exclude)**/*.md",
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  ).trim();
if (!/^[1-9]\d{0,15}$/.test(release)) throw new Error("Invalid PLANA_RELEASE_NUMBER");
const version = `${serverManifest.version}-plana.${release}`;
const inputsDigest = computeInputsDigest(version);

const matchesCurrentStamp = (): boolean => {
  if (!NodeFS.existsSync(stampPath)) return false;
  try {
    const existing = decodeBuildStamp(NodeFS.readFileSync(stampPath, "utf8"));
    return isBuildStampMatch(existing, {
      version,
      inputsDigest,
      tarballSha256: sha256File(tarball),
      sandboxFilesSha256: sha256Dir(sandboxFilesDir),
    });
  } catch {
    return false;
  }
};

if (verifyOnly) {
  if (matchesCurrentStamp()) {
    console.log(`Sandbox t3@${version} up to date (build stamp matched; skipped rebuild).`);
    process.exit(0);
  }
  console.error(
    `Sandbox artifacts do not match the current checkout (expected t3@${version}, stamp ${NodePath.relative(repoRoot, stampPath)} missing or stale). Re-run without --skip-build.`,
  );
  process.exit(1);
}

withSandboxPackLock(() => {
  if (!forceRebuild && matchesCurrentStamp()) {
    console.log(`Sandbox t3@${version} up to date (build stamp matched; skipped rebuild).`);
    return;
  }

  NodeChildProcess.execFileSync("vp", ["pack"], {
    cwd: NodePath.join(repoRoot, "infra/plana"),
    stdio: "inherit",
  });

  NodeChildProcess.execFileSync(process.execPath, ["--run", "build:bundle"], {
    cwd: serverDir,
    stdio: "inherit",
    env: { ...process.env, APP_VERSION: version, T3CODE_SANDBOX_BUILD: "1" },
  });

  // The bundle inlines everything but the runtime externals, which npm installs at their locked
  // versions. Sandboxes are reached through the hosted web app, so the web client is left out.
  const installedVersion = (name: string): string =>
    (
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(serverDir, "node_modules", name, "package.json"), "utf8"),
      ) as { version: string }
    ).version;
  const dependencies = Object.fromEntries(
    Object.keys(serverManifest.dependencies)
      .filter(isRuntimeExternalCliDependency)
      .toSorted()
      .map((name) => [name, installedVersion(name)]),
  );

  let tarballSha256: string | null = null;
  const stageDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sandbox-pack-"));
  try {
    const distDir = NodePath.join(serverDir, "dist");
    NodeFS.cpSync(distDir, NodePath.join(stageDir, "dist"), {
      recursive: true,
      filter: (source) => source !== NodePath.join(distDir, "client") && !source.endsWith(".map"),
    });
    NodeFS.writeFileSync(
      NodePath.join(stageDir, "package.json"),
      `${JSON.stringify(
        {
          name: "t3",
          version,
          type: "module",
          bin: { t3: "./dist/bin.mjs" },
          files: ["dist"],
          engines: serverManifest.engines,
          dependencies,
        },
        null,
        2,
      )}\n`,
    );
    const packed = NodeChildProcess.execFileSync("npm", ["pack", "--json"], {
      cwd: stageDir,
      encoding: "utf8",
    });
    const [{ filename }] = JSON.parse(packed) as [{ filename: string }];
    const stagedTarball = NodePath.join(stageDir, filename);
    tarballSha256 = sha256File(stagedTarball);
    const tmpTarball = `${tarball}.tmp-${process.pid}`;
    NodeFS.copyFileSync(stagedTarball, tmpTarball);
    NodeFS.renameSync(tmpTarball, tarball);
  } finally {
    NodeFS.rmSync(stageDir, { recursive: true, force: true });
  }

  const sandboxFilesSha256 = sha256Dir(sandboxFilesDir);
  if (tarballSha256 && sandboxFilesSha256) {
    if (sha256File(tarball) !== tarballSha256) {
      throw new Error("Sandbox tarball changed unexpectedly during publication.");
    }
    NodeFS.mkdirSync(NodePath.dirname(stampPath), { recursive: true });
    const tmpStamp = `${stampPath}.tmp-${process.pid}`;
    NodeFS.writeFileSync(
      tmpStamp,
      `${encodeBuildStamp({
        version,
        inputsDigest,
        tarballSha256,
        sandboxFilesSha256,
        builtAt: DateTime.formatIso(DateTime.nowUnsafe()),
      })}\n`,
    );
    NodeFS.renameSync(tmpStamp, stampPath);
  }
  console.log(`Packed t3@${version} to ${NodePath.relative(process.cwd(), tarball)}`);
});
