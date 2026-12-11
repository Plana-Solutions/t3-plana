#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off - Standalone operational script.
// Uploads local files and folders to a Plana project's `files/` in R2, keeping each folder's
// relative paths. Re-runs overwrite the same keys with the same bytes.
//   infisical run --env=dev --path=/sandbox-wake -- node infra/plana/scripts/seed-project-files.ts \
//     --org <orgId> --project helgafjall --bucket <PlanaProjectFiles bucket> "Genova - Piloter" a.pdf
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { ProjectSlug } from "@t3tools/contracts/sandbox";
import * as Schema from "effect/Schema";

import { projectFileKey, projectFilesPrefix } from "../src/projectFiles.ts";

const { values: flags, positionals: inputs } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    org: { type: "string" },
    project: { type: "string" },
    bucket: { type: "string" },
  },
});
const { org, project, bucket } = flags;
if (!org || !project || !bucket || inputs.length === 0) {
  throw new Error("usage: --org <orgId> --project <slug> --bucket <name> <files or folders...>");
}
const slug = Schema.decodeSync(ProjectSlug)(project);
const accountId = requiredEnv("CLOUDFLARE_ACCOUNT_ID");
const apiToken = requiredEnv("CLOUDFLARE_API_TOKEN");

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** A file keeps its name; a folder keeps its own name and every path below it. */
function* uploads(input: string): Generator<{ path: string; relativePath: string }> {
  const root = NodePath.resolve(input);
  if (!NodeFS.statSync(root).isDirectory()) {
    yield { path: root, relativePath: NodePath.basename(root) };
    return;
  }
  const base = NodePath.dirname(root);
  for (const entry of NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    yield { path, relativePath: NodePath.relative(base, path).split(NodePath.sep).join("/") };
  }
}

let count = 0;
for (const input of inputs) {
  for (const { path, relativePath } of uploads(input)) {
    // macOS hands out decomposed (NFD) names; keys stay composed so `å` is one key everywhere.
    const key = projectFileKey(org, slug, relativePath.normalize("NFC"));
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "cf-r2-jurisdiction": "eu",
          "content-type": "application/octet-stream",
        },
        body: NodeFS.readFileSync(path),
      },
    );
    if (!response.ok) {
      throw new Error(`PUT ${key}: HTTP ${response.status} ${await response.text()}`);
    }
    count += 1;
    console.log(`uploaded ${path} -> ${key}`);
  }
}
console.log(`${count} file(s) in ${bucket}/${projectFilesPrefix(org, slug)}`);
