#!/usr/bin/env node
// Uploads local files and folders to an organization's `files/` in R2, keeping each folder's
// relative paths. Re-runs overwrite the same keys with the same bytes.
//   infisical run --env=dev --path=/ --path=/executor-files -- node infra/plana/scripts/seed-project-files.ts \
//     --org <orgId> [--project case-1] "Genova - Piloter" a.pdf
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectSlug } from "@t3tools/contracts/sandbox";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  companyFileId,
  orgPrefix,
  projectFileKey,
  projectFilesPrefix,
} from "../src/projectFiles.ts";

export class SeedUploadError extends Schema.TaggedError<SeedUploadError>()("SeedUploadError", {
  key: Schema.String,
  status: Schema.Number,
  body: Schema.String,
}) {
  override get message(): string {
    return `PUT ${this.key}: HTTP ${this.status} ${this.body}`;
  }
}

export interface SeedFile {
  readonly path: string;
  /** `/`-separated and NFC, so a macOS (NFD) `å` lands on the same key as everywhere else. */
  readonly relativePath: string;
}

/** A file keeps its name; a folder keeps its own name and every path below it, minus dotfiles. */
export const collectFiles = Effect.fn("SeedProjectFiles.collectFiles")(function* (input: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(input);
  const name = path.basename(root);
  if ((yield* fs.stat(root)).type !== "Directory") {
    return [{ path: root, relativePath: name.normalize("NFC") }];
  }
  const files: Array<SeedFile> = [];
  for (const entry of yield* fs.readDirectory(root, { recursive: true })) {
    const segments = entry.split(path.sep);
    if (segments.some((segment) => segment.startsWith("."))) continue;
    const file = path.join(root, entry);
    if ((yield* fs.stat(file)).type !== "File") continue;
    files.push({ path: file, relativePath: [name, ...segments].join("/").normalize("NFC") });
  }
  return files.toSorted((a, b) => a.relativePath.localeCompare(b.relativePath));
});

const contentTypes: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json",
  ".csv": "text/csv; charset=utf-8",
};

/** R2 replays the stored type on presigned GETs, so PDFs and images open inline in a browser. */
const contentTypeFor = (relativePath: string): string => {
  const dot = relativePath.lastIndexOf(".");
  const extension = dot === -1 ? "" : relativePath.slice(dot).toLowerCase();
  return contentTypes[extension] ?? "application/octet-stream";
};

export interface SeedTarget {
  readonly orgId: string;
  readonly slug?: ProjectSlug | undefined;
  readonly bucket: string;
  readonly accountId: string;
  readonly apiToken: Redacted.Redacted<string>;
}

export const seedProjectFiles = Effect.fn("SeedProjectFiles.seed")(function* (
  target: SeedTarget,
  inputs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const client = yield* HttpClient.HttpClient;
  let count = 0;
  for (const input of inputs) {
    for (const file of yield* collectFiles(input)) {
      const key = projectFileKey(target.orgId, target.slug, file.relativePath);
      const response = yield* HttpClientRequest.put(
        `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/r2/buckets/${target.bucket}/objects/${encodeURIComponent(key)}`,
      ).pipe(
        HttpClientRequest.bearerToken(Redacted.value(target.apiToken)),
        HttpClientRequest.setHeader("cf-r2-jurisdiction", "eu"),
        HttpClientRequest.bodyUint8Array(
          yield* fs.readFile(file.path),
          contentTypeFor(file.relativePath),
        ),
        client.execute,
      );
      if (response.status < 200 || response.status >= 300) {
        return yield* new SeedUploadError({
          key,
          status: response.status,
          body: yield* response.text,
        });
      }
      count += 1;
      yield* Console.log(`uploaded ${file.path} -> ${key}`);
    }
  }
  yield* Console.log(
    `${count} file(s) in ${target.bucket}/${projectFilesPrefix(target.orgId, target.slug)}`,
  );
  return count;
});

const decodeFileTarget = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      R2_BUCKET: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{3,63}$/)),
      R2_ORG_PREFIX: Schema.String,
    }),
  ),
);

const command = Command.make(
  "seed-project-files",
  {
    org: Flag.String("org").pipe(Flag.withDescription("The organization id that owns the files.")),
    project: Flag.String("project").pipe(
      Flag.withSchema(ProjectSlug),
      Flag.withDescription("Optional project slug. Omit to keep the files at organization level."),
      Flag.optional,
    ),
    inputs: Argument.String("inputs").pipe(
      Argument.atLeast(1),
      Argument.withDescription("Files or folders to upload."),
    ),
  },
  ({ org, project, inputs }) =>
    Effect.gen(function* () {
      const id = yield* companyFileId(org);
      const settings = yield* Config.Redacted(`R2_${id.toUpperCase()}`);
      const target = decodeFileTarget(Redacted.value(settings));
      if (Option.isNone(target) || target.value.R2_ORG_PREFIX !== orgPrefix(org)) {
        return yield* Effect.die("Invalid company file settings");
      }
      yield* seedProjectFiles(
        {
          orgId: org,
          slug: Option.getOrUndefined(project),
          bucket: target.value.R2_BUCKET,
          accountId: yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID"),
          apiToken: yield* Config.Redacted("CLOUDFLARE_API_TOKEN"),
        },
        inputs,
      );
    }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
