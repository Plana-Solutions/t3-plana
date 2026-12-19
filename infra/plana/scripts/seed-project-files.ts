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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly realRoot: string;
  readonly isSingleFile: boolean;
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
    const realDir = yield* realpathEntry(path.dirname(root));
    const canonicalPath = path.join(realDir, name);
    return [
      {
        path: canonicalPath,
        relativePath: name.normalize("NFC"),
        dev: rootStat.dev,
        ino: rootStat.ino,
        size: rootStat.size,
        mtimeMs: rootStat.mtimeMs,
        ctimeMs: rootStat.ctimeMs,
        realRoot: realDir,
        isSingleFile: true,
      },
    ];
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
  // Traverse from the canonical directory root so symlinked ancestors (e.g. /tmp -> /private/tmp)
  // never trigger false path-escape rejections while keeping `name` for destination keys.
  const queue: Array<{ readonly dir: string; readonly segments: ReadonlyArray<string> }> = [
    { dir: realRoot, segments: [] },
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
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          realRoot,
          isSingleFile: false,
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

const readVerifiedSeedFile = Effect.fn("SeedProjectFiles.readVerified")(function* (file: SeedFile) {
  const path = yield* Path.Path;
  const realRootPrefix = file.realRoot.endsWith(path.sep)
    ? file.realRoot
    : `${file.realRoot}${path.sep}`;
  // Verify every ancestor inside realRoot is not a symlink and open the leaf with O_NOFOLLOW.
  const relFromRoot = path.relative(file.realRoot, file.path);
  if (!file.isSingleFile && (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot))) {
    return yield* new SeedInputError({
      path: file.path,
      reason: "path escapes the selected import directory",
    });
  }
  if (!file.isSingleFile) {
    let cursor = file.realRoot;
    for (const part of relFromRoot.split(path.sep)) {
      if (!part || part === ".") continue;
      cursor = path.join(cursor, part);
      const stepStat = yield* lstatEntry(cursor);
      if (stepStat.isSymbolicLink()) {
        return yield* new SeedInputError({
          path: cursor,
          reason: "symlink appeared during import",
        });
      }
    }
  }
  const realBefore = yield* realpathEntry(file.path);
  if (!realBefore.startsWith(realRootPrefix)) {
    return yield* new SeedInputError({
      path: file.path,
      reason: "path resolves outside the selected import directory",
    });
  }
  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  return yield* Effect.try({
    try: () => {
      const fd = NodeFS.openSync(file.path, openFlags);
      try {
        const opened = NodeFS.fstatSync(fd);
        if (!opened.isFile()) {
          throw new Error("opened entry is not a regular file");
        }
        if (
          opened.dev !== file.dev ||
          opened.ino !== file.ino ||
          opened.size !== file.size ||
          opened.mtimeMs !== file.mtimeMs ||
          opened.ctimeMs !== file.ctimeMs
        ) {
          throw new Error("file changed between collection and upload");
        }
        const bytes = new Uint8Array(NodeFS.readFileSync(fd));
        const after = NodeFS.fstatSync(fd);
        if (
          bytes.byteLength !== file.size ||
          after.size !== file.size ||
          after.mtimeMs !== file.mtimeMs ||
          after.ctimeMs !== file.ctimeMs
        ) {
          throw new Error("file modified during upload read");
        }
        const realAfter = NodeFS.realpathSync(file.path);
        const lstatAfter = NodeFS.lstatSync(file.path);
        if (
          !realAfter.startsWith(realRootPrefix) ||
          lstatAfter.isSymbolicLink() ||
          lstatAfter.dev !== opened.dev ||
          lstatAfter.ino !== opened.ino
        ) {
          throw new Error("path or parent directory changed during upload");
        }
        return bytes;
      } finally {
        NodeFS.closeSync(fd);
      }
    },
    catch: (cause) =>
      new SeedInputError({
        path: file.path,
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
  });
});

const CONFLICT_RETRY_DELAYS = [
  Duration.millis(200),
  Duration.millis(500),
  Duration.millis(1_000),
] as const;

export const seedProjectFiles = Effect.fn("SeedProjectFiles.seed")(function* (
  target: SeedTarget,
  inputs: ReadonlyArray<string>,
) {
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
      const bytes = yield* readVerifiedSeedFile(file);
      const contentType = contentTypeFor(file.relativePath);
      const encodedKey = key.split("/").map(encodeURIComponent).join("/");
      let outcome: "uploaded" | "skipped" | undefined;
      for (let attempt = 0; attempt <= CONFLICT_RETRY_DELAYS.length; attempt += 1) {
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
        if (response.status === 412) {
          outcome = "skipped";
          break;
        }
        if (response.status >= 200 && response.status < 300) {
          outcome = "uploaded";
          break;
        }
        if (response.status === 409 && attempt < CONFLICT_RETRY_DELAYS.length) {
          yield* Effect.sleep(CONFLICT_RETRY_DELAYS[attempt]!);
          continue;
        }
        return yield* new SeedUploadError({
          key,
          status: response.status,
          body: yield* response.text,
        });
      }
      seenKeys.add(key);
      if (outcome === "skipped") {
        skipped += 1;
        yield* Console.log(`skipped existing ${file.path} -> ${key}`);
      } else {
        uploaded += 1;
        yield* Console.log(`uploaded ${file.path} -> ${key}`);
      }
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
