#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Standalone operational CLI script.
// Uploads local files and folders to an organization's `files/` in R2, keeping each folder's
// relative paths. Create-only (`If-None-Match: *`): existing originals are skipped, never overwritten.
//   infisical run --env=dev --path=/ --path=/executor-files -- node infra/plana/scripts/seed-project-files.ts \
//     --org <orgId> [--project case-1] "Genova - Piloter" a.pdf
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { sign } from "@distilled.cloud/aws4signer";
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
import { ParentSecret } from "../src/provisioning/model.ts";

export class SeedUploadError extends Schema.TaggedError<SeedUploadError>()("SeedUploadError", {
  key: Schema.String,
  status: Schema.Number,
  body: Schema.String,
}) {
  override get message(): string {
    return `PUT ${this.key}: HTTP ${this.status} ${this.body}`;
  }
}

export class SeedInputError extends Schema.TaggedError<SeedInputError>()("SeedInputError", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Refusing import path '${this.path}': ${this.reason}`;
  }
}

export interface SeedFile {
  readonly path: string;
  /** `/`-separated and NFC, so a macOS (NFD) `å` lands on the same key as everywhere else. */
  readonly relativePath: string;
}

const lstatEntry = (entryPath: string) =>
  Effect.try({
    try: () => NodeFS.lstatSync(entryPath),
    catch: (cause) =>
      new SeedInputError({
        path: entryPath,
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
  });

const realpathEntry = (entryPath: string) =>
  Effect.try({
    try: () => NodeFS.realpathSync(entryPath),
    catch: (cause) =>
      new SeedInputError({
        path: entryPath,
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
  });

/** A file keeps its name; a folder keeps its own name and every path below it, minus dotfiles. */
export const collectFiles = Effect.fn("SeedProjectFiles.collectFiles")(function* (input: string) {
  const path = yield* Path.Path;
  const root = path.resolve(input);
  const name = path.basename(root);
  const rootStat = yield* lstatEntry(root);
  if (rootStat.isSymbolicLink()) {
    return yield* new SeedInputError({ path: root, reason: "symlinks are not permitted" });
  }
  if (rootStat.isFile()) {
    return [{ path: root, relativePath: name.normalize("NFC") }];
  }
  if (!rootStat.isDirectory()) {
    return yield* new SeedInputError({
      path: root,
      reason: "only regular files and directories are supported",
    });
  }
  const realRoot = yield* realpathEntry(root);
  const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const files: Array<SeedFile> = [];
  const queue: Array<{ readonly dir: string; readonly segments: ReadonlyArray<string> }> = [
    { dir: root, segments: [] },
  ];
  while (queue.length > 0) {
    const { dir, segments } = queue.shift()!;
    const entries = yield* Effect.try({
      try: () => NodeFS.readdirSync(dir, { withFileTypes: true }),
      catch: (cause) =>
        new SeedInputError({
          path: dir,
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      const stat = yield* lstatEntry(fullPath);
      if (stat.isSymbolicLink()) {
        return yield* new SeedInputError({
          path: fullPath,
          reason: "symlinks inside import directories are not permitted",
        });
      }
      const realEntry = yield* realpathEntry(fullPath);
      if (!realEntry.startsWith(realRootPrefix)) {
        return yield* new SeedInputError({
          path: fullPath,
          reason: "path resolves outside the selected import directory",
        });
      }
      const nextSegments = [...segments, entry.name];
      if (stat.isDirectory()) {
        queue.push({ dir: fullPath, segments: nextSegments });
      } else if (stat.isFile()) {
        files.push({
          path: fullPath,
          relativePath: [name, ...nextSegments].join("/").normalize("NFC"),
        });
      }
    }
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
  /** R2 S3 endpoint (defaults to `https://${accountId}.eu.r2.cloudflarestorage.com`). */
  readonly endpoint?: string | undefined;
  /** Optional explicit R2 S3 credentials; otherwise derived from `apiToken` via token verification. */
  readonly accessKeyId?: string | undefined;
  readonly secretAccessKey?: Redacted.Redacted<string> | undefined;
  readonly apiToken?: Redacted.Redacted<string> | undefined;
}

const decodeTokenVerify = Schema.decodeUnknownOption(
  Schema.Struct({
    success: Schema.Boolean,
    result: Schema.optional(Schema.Struct({ id: Schema.NonEmptyString })),
  }),
);

const resolveS3Credentials = Effect.fn("SeedProjectFiles.resolveS3Credentials")(function* (
  target: SeedTarget,
) {
  if (target.accessKeyId && target.secretAccessKey) {
    return { accessKeyId: target.accessKeyId, secretAccessKey: target.secretAccessKey };
  }
  if (!target.apiToken) {
    return yield* new SeedUploadError({
      key: projectFilesPrefix(target.orgId, target.slug),
      status: 401,
      body: "Missing R2 S3 credentials or CLOUDFLARE_API_TOKEN",
    });
  }
  const client = yield* HttpClient.HttpClient;
  const rawToken = Redacted.value(target.apiToken);
  const verifyUrls = [
    `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/tokens/verify`,
    "https://api.cloudflare.com/client/v4/user/tokens/verify",
  ];
  let tokenId: string | undefined;
  let lastStatus = 401;
  let lastBody = "Could not verify Cloudflare API token";
  for (const url of verifyUrls) {
    const response = yield* HttpClientRequest.get(url).pipe(
      HttpClientRequest.bearerToken(rawToken),
      client.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    );
    if (response.status === 200) {
      const parsed = decodeTokenVerify(yield* response.json.pipe(Effect.orElseSucceed(() => null)));
      if (Option.isSome(parsed) && parsed.value.success && parsed.value.result?.id) {
        tokenId = parsed.value.result.id;
        break;
      }
    }
    lastStatus = response.status;
    lastBody = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  }
  if (!tokenId) {
    return yield* new SeedUploadError({
      key: projectFilesPrefix(target.orgId, target.slug),
      status: lastStatus,
      body: lastBody,
    });
  }
  const secretAccessKey = Redacted.make(
    NodeCrypto.createHash("sha256").update(rawToken).digest("hex"),
  );
  return { accessKeyId: tokenId, secretAccessKey };
});

export const seedProjectFiles = Effect.fn("SeedProjectFiles.seed")(function* (
  target: SeedTarget,
  inputs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const client = yield* HttpClient.HttpClient;
  const { accessKeyId, secretAccessKey } = yield* resolveS3Credentials(target);
  const endpoint = (
    target.endpoint ?? `https://${target.accountId}.eu.r2.cloudflarestorage.com`
  ).replace(/\/+$/, "");
  const seenKeys = new Set<string>();
  let uploaded = 0;
  let skipped = 0;
  for (const input of inputs) {
    for (const file of yield* collectFiles(input)) {
      const key = projectFileKey(target.orgId, target.slug, file.relativePath);
      if (seenKeys.has(key)) {
        skipped += 1;
        yield* Console.log(`skipped duplicate ${file.path} -> ${key}`);
        continue;
      }
      seenKeys.add(key);
      const bytes = yield* fs.readFile(file.path);
      const contentType = contentTypeFor(file.relativePath);
      const encodedKey = key.split("/").map(encodeURIComponent).join("/");
      const signed = yield* sign({
        method: "PUT",
        url: `${endpoint}/${target.bucket}/${encodedKey}`,
        headers: { "if-none-match": "*", "content-type": contentType },
        body: bytes,
        service: "s3",
        region: "auto",
        accessKeyId,
        secretAccessKey,
      });
      const response = yield* HttpClientRequest.put(signed.url).pipe(
        HttpClientRequest.setHeaders(signed.headers),
        HttpClientRequest.bodyUint8Array(bytes, contentType),
        client.execute,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      );
      if (response.status === 412 || response.status === 409) {
        skipped += 1;
        yield* Console.log(`skipped existing ${file.path} -> ${key}`);
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* new SeedUploadError({
          key,
          status: response.status,
          body: yield* response.text,
        });
      }
      uploaded += 1;
      yield* Console.log(`uploaded ${file.path} -> ${key}`);
    }
  }
  yield* Console.log(
    `${uploaded} uploaded, ${skipped} skipped in ${target.bucket}/${projectFilesPrefix(target.orgId, target.slug)}`,
  );
  return uploaded;
});

const decodeFileTarget = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      R2_BUCKET: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{3,63}$/)),
      R2_ORG_PREFIX: Schema.String,
    }),
  ),
);

const decodeParentSecret = Schema.decodeOption(ParentSecret);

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
      const rawSettings = Redacted.value(settings);
      const parentTarget = decodeParentSecret(rawSettings);
      if (Option.isSome(parentTarget) && parentTarget.value.orgId === org) {
        const endpointHost = new URL(parentTarget.value.endpoint).hostname;
        const accountId = endpointHost.split(".")[0] ?? "";
        yield* seedProjectFiles(
          {
            orgId: org,
            slug: Option.getOrUndefined(project),
            bucket: parentTarget.value.bucketName,
            accountId,
            endpoint: parentTarget.value.endpoint,
            accessKeyId: parentTarget.value.accessKeyId,
            secretAccessKey: Redacted.make(parentTarget.value.secretAccessKey),
          },
          inputs,
        );
        return;
      }
      const target = decodeFileTarget(rawSettings);
      if (Option.isNone(target) || target.value.R2_ORG_PREFIX !== orgPrefix(org)) {
        return yield* Effect.die("Invalid company file settings");
      }
      const accessKeyId = Option.getOrUndefined(
        yield* Config.option(Config.NonEmptyString("R2_ACCESS_KEY_ID")),
      );
      const secretAccessKey = Option.getOrUndefined(
        yield* Config.option(Config.Redacted("R2_SECRET_ACCESS_KEY")),
      );
      const apiToken =
        accessKeyId && secretAccessKey ? undefined : yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
      yield* seedProjectFiles(
        {
          orgId: org,
          slug: Option.getOrUndefined(project),
          bucket: target.value.R2_BUCKET,
          accountId: yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID"),
          accessKeyId,
          secretAccessKey,
          apiToken,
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
