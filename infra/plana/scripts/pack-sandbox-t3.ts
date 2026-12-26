#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone operational script.
// Builds this checkout's `t3` server and packs it as sandbox-image/t3.tgz, the npm package the
// PlanaSandboxImage build installs, and bundles the organization-files mounts as
// sandbox-image/sandbox-files. Run before deploying or planning PlanaSandboxWake.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isRuntimeExternalCliDependency } from "../../../scripts/lib/cli-external-packages.ts";
import serverManifest from "../../../apps/server/package.json" with { type: "json" };

const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
const serverDir = NodePath.join(repoRoot, "apps/server");
const tarball = NodePath.join(import.meta.dirname, "../sandbox-image/t3.tgz");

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

NodeChildProcess.execFileSync("vp", ["pack"], {
  cwd: NodePath.join(repoRoot, "infra/plana"),
  stdio: "inherit",
});

NodeChildProcess.execFileSync(process.execPath, ["--run", "build:bundle"], {
  cwd: serverDir,
  stdio: "inherit",
  env: {
    ...process.env,
    APP_VERSION: version,
    T3CODE_SANDBOX_BUILD: "1",
    // Sandbox releases never ship as an official telemetry channel or a SEA executable.
    T3CODE_TELEMETRY_CHANNEL: "dev",
    T3CODE_PACK_EXE: "",
  },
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
  NodeFS.copyFileSync(NodePath.join(stageDir, filename), tarball);
} finally {
  NodeFS.rmSync(stageDir, { recursive: true, force: true });
}
console.log(`Packed t3@${version} to ${NodePath.relative(process.cwd(), tarball)}`);
