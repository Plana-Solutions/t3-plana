// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeSandboxBackupSync } from "./sandboxBackupSync.ts";
import { runSandboxBoot, SandboxBootStepError } from "./sandboxBoot.ts";

const TestLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);

const TEST_CREDS: SandboxBackupCredentials = {
  AccessKeyId: "AKIA_TEST_KEY",
  SecretAccessKey: "test-secret-access-key",
  Token: "test-session-token",
  Expiration: "2026-12-12T00:00:00Z",
  Bucket: "plana-backups",
  Endpoint: "https://acct.eu.r2.cloudflarestorage.com",
  Prefix: "env-1/",
};

function makeFakeR2(initial: Record<string, string | Uint8Array> = {}, pageSize = 100) {
  const objects = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(initial)) {
    objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value);
  }
  const requests: Array<{ readonly method: string; readonly url: string }> = [];

  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({ method: request.method, url: request.url });
      expect(request.headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\/\d{8}\/auto\/s3\/aws4_request,/,
      );
      expect(request.headers["x-amz-security-token"]).toBe("test-session-token");

      const parsed = new URL(request.url);
      const bucketPrefix = `/${TEST_CREDS.Bucket}`;
      const rest = parsed.pathname.slice(bucketPrefix.length);

      if (request.method === "GET" && parsed.searchParams.get("list-type") === "2") {
        const prefix = parsed.searchParams.get("prefix") ?? "";
        const cursor = Number(parsed.searchParams.get("continuation-token") ?? "0");
        const matching = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
        const slice = matching.slice(cursor, cursor + pageSize);
        const truncated = cursor + pageSize < matching.length;
        const escapeXml = (s: string) =>
          s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        const xml =
          `<ListBucketResult>` +
          `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>` +
          (truncated ? `<NextContinuationToken>${cursor + pageSize}</NextContinuationToken>` : "") +
          slice.map((key) => `<Contents><Key>${escapeXml(key)}</Key></Contents>`).join("") +
          `</ListBucketResult>`;
        return HttpClientResponse.fromWeb(
          request,
          new Response(xml, { status: 200, headers: { "content-type": "application/xml" } }),
        );
      }

      const key = rest.replace(/^\/+/, "").split("/").map(decodeURIComponent).join("/");

      if (request.method === "GET") {
        const value = objects.get(key);
        if (value === undefined) {
          return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(Buffer.from(value), { status: 200 }),
        );
      }

      if (request.method === "PUT") {
        const bytes =
          request.body._tag === "Uint8Array"
            ? new Uint8Array(request.body.body)
            : new Uint8Array(0);
        objects.set(key, bytes);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }

      if (request.method === "DELETE") {
        objects.delete(key);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }

      return HttpClientResponse.fromWeb(request, new Response("Bad Request", { status: 400 }));
    }),
  );

  return { objects, requests, httpClient };
}

describe("sandboxBackupSync", () => {
  it.effect(
    "restores paginated objects with private permissions, blocks traversal, and avoids reuploading restored files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const r2 = makeFakeR2(
          {
            "env-1/files/settings.json": '{"theme":"plana"}',
            "env-1/files/secrets/relay.json": '{"token":"secret"}',
            "env-1/files/attachments/a&b.txt": "hello attachment",
            "env-1/files/../escape.txt": "must not write",
          },
          2,
        );
        const backup = yield* makeSandboxBackupSync(stateDir).pipe(
          Effect.provideService(HttpClient.HttpClient, r2.httpClient),
        );

        yield* backup.restore(TEST_CREDS);

        expect(NodeFS.readFileSync(NodePath.join(stateDir, "settings.json"), "utf8")).toBe(
          '{"theme":"plana"}',
        );
        expect(NodeFS.readFileSync(NodePath.join(stateDir, "secrets/relay.json"), "utf8")).toBe(
          '{"token":"secret"}',
        );
        expect(NodeFS.readFileSync(NodePath.join(stateDir, "attachments/a&b.txt"), "utf8")).toBe(
          "hello attachment",
        );
        expect(NodeFS.existsSync(NodePath.join(stateDir, "..", "escape.txt"))).toBe(false);

        // Unfinished uploads and secret writes must not trigger a backup.
        const countBefore = r2.requests.length;
        NodeFS.writeFileSync(
          NodePath.join(stateDir, "attachments/doc.bin.12345678-1234-4321-8123-123456789abc.part"),
          "unfinished",
        );
        NodeFS.writeFileSync(
          NodePath.join(stateDir, "secrets/key.json.12345678-1234-4321-8123-123456789abc.tmp"),
          "unfinished",
        );

        yield* backup.sync(TEST_CREDS);
        expect(r2.requests.length).toBe(countBefore);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect(
    "incrementally uploads new/changed files, skips unchanged and SQLite files, and deletes removed files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const r2 = makeFakeR2({ "env-1/files/secrets/stale.json": "old-secret" });
        const backup = yield* makeSandboxBackupSync(stateDir).pipe(
          Effect.provideService(HttpClient.HttpClient, r2.httpClient),
        );

        NodeFS.mkdirSync(NodePath.join(stateDir, "attachments"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(stateDir, "settings.json"), '{"v":1}');
        NodeFS.writeFileSync(NodePath.join(stateDir, "attachments/doc.tmp"), "pdf-bytes");
        NodeFS.writeFileSync(NodePath.join(stateDir, "secrets/key.json"), "top-secret");
        NodeFS.writeFileSync(NodePath.join(stateDir, "statev2.sqlite"), "ignored-sqlite");
        NodeFS.writeFileSync(NodePath.join(stateDir, "secrets/partial.tmp.123"), "ignored-tmp");

        yield* backup.sync(TEST_CREDS);

        // First sync reconciles remote inventory and removes stale objects from prior boots.
        expect([...r2.objects.keys()].sort()).toEqual([
          "env-1/files/attachments/doc.tmp",
          "env-1/files/secrets/key.json",
          "env-1/files/settings.json",
        ]);
        expect(r2.requests.filter((r) => r.method === "PUT")).toHaveLength(3);
        expect(r2.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);

        // Update settings.json and remove secrets/key.json; attachment stays untouched (0 PUTs for it).
        NodeFS.writeFileSync(NodePath.join(stateDir, "settings.json"), '{"v":2}');
        NodeFS.unlinkSync(NodePath.join(stateDir, "secrets/key.json"));

        const beforeSecond = r2.requests.length;
        yield* backup.sync(TEST_CREDS);

        const secondRequests = r2.requests.slice(beforeSecond);
        expect(secondRequests.map((r) => r.method).sort()).toEqual(["DELETE", "PUT"]);
        expect(new TextDecoder().decode(r2.objects.get("env-1/files/settings.json"))).toBe(
          '{"v":2}',
        );
        expect(r2.objects.has("env-1/files/secrets/key.json")).toBe(false);
        expect(r2.objects.has("env-1/files/attachments/doc.tmp")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect("reports an unreadable file after backing up its readable siblings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const settings = NodePath.join(stateDir, "settings.json");
      yield* fs.writeFileString(settings, "new");
      yield* fs.writeFileString(NodePath.join(stateDir, "keybindings.json"), "keys");
      const r2 = makeFakeR2({ "env-1/files/settings.json": "old" });
      const busy = PlatformError.systemError({
        _tag: "Busy",
        module: "FileSystem",
        method: "readFile",
      });
      let blocked = true;
      const backup = yield* makeSandboxBackupSync(stateDir).pipe(
        Effect.provideService(HttpClient.HttpClient, r2.httpClient),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFile: (path) =>
            path === settings && blocked ? Effect.fail(busy) : fs.readFile(path),
        }),
      );

      const error = yield* Effect.flip(backup.sync(TEST_CREDS));
      expect(error.operation).toBe("put");
      expect(new TextDecoder().decode(r2.objects.get("env-1/files/keybindings.json"))).toBe("keys");
      expect(new TextDecoder().decode(r2.objects.get("env-1/files/settings.json"))).toBe("old");

      blocked = false;
      yield* backup.sync(TEST_CREDS);
      expect(new TextDecoder().decode(r2.objects.get("env-1/files/settings.json"))).toBe("new");
      expect(r2.requests.filter((r) => r.method === "PUT")).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect.each(["available", "busy", "reused inode"] as const)(
    "reports a same-size replacement during recovery (%s)",
    (check) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const settings = NodePath.join(stateDir, "settings.json");
        const replacement = NodePath.join(stateDir, "replacement");
        yield* fs.writeFileString(settings, "v1");
        yield* fs.writeFileString(replacement, "v2");
        const r2 = makeFakeR2();
        let puts = 0;
        const httpClient = HttpClient.make((request) => {
          if (request.method === "PUT" && ++puts === 1) {
            return fs
              .rename(replacement, settings)
              .pipe(Effect.orDie, Effect.andThen(r2.httpClient.execute(request)));
          }
          return r2.httpClient.execute(request);
        });
        const busy = PlatformError.systemError({
          _tag: "Busy",
          module: "FileSystem",
          method: "stat",
        });
        let failed = false;
        const backup = yield* makeSandboxBackupSync(stateDir).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (path) => {
              if (check === "busy" && path === settings && puts === 1 && !failed) {
                failed = true;
                return Effect.fail(busy);
              }
              if (check === "reused inode" && path === settings) {
                return fs.stat(path).pipe(
                  Effect.map((info) => ({
                    ...info,
                    ino: Option.some(1n),
                    mtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(0))),
                    birthtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(puts))),
                  })),
                );
              }
              return fs.stat(path);
            },
          }),
        );
        const remote = () => new TextDecoder().decode(r2.objects.get("env-1/files/settings.json"));

        expect(yield* Effect.isFailure(backup.sync(TEST_CREDS, "recovery"))).toBe(true);
        expect(failed).toBe(check === "busy");
        expect(remote()).toBe("v1");
        yield* backup.sync(TEST_CREDS, "recovery");
        expect(remote()).toBe("v2");
        expect(puts).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect(
    "keeps a just-uploaded root file through a recovery retry while its path is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const settings = NodePath.join(stateDir, "settings.json");
        yield* fs.writeFileString(settings, "v1");
        const r2 = makeFakeR2({ "env-1/files/keybindings.json": "stale" });
        const httpClient = HttpClient.make((request) =>
          request.method === "PUT"
            ? fs.remove(settings).pipe(Effect.orDie, Effect.andThen(r2.httpClient.execute(request)))
            : r2.httpClient.execute(request),
        );
        const backup = yield* makeSandboxBackupSync(stateDir).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        );

        expect(yield* Effect.isFailure(backup.sync(TEST_CREDS, "recovery"))).toBe(true);
        expect(r2.objects.has("env-1/files/keybindings.json")).toBe(false);
        yield* backup.sync(TEST_CREDS, "recovery");
        expect(new TextDecoder().decode(r2.objects.get("env-1/files/settings.json"))).toBe("v1");

        yield* backup.sync(TEST_CREDS);
        expect(r2.objects.has("env-1/files/settings.json")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect("flushes the latest edit after interrupting a recovery upload on shutdown", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const settings = NodePath.join(stateDir, "settings.json");
      const r2 = makeFakeR2();
      const uploading = yield* Deferred.make<string>();
      const shutdown = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      let puts = 0;
      const httpClient = HttpClient.make((request) => {
        if (request.method === "PUT" && ++puts === 1) {
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          return Deferred.succeed(uploading, body).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        }
        return r2.httpClient.execute(request);
      });
      const backup = yield* makeSandboxBackupSync(stateDir).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      const offline = new SandboxBootStepError({
        reason: "backup_credentials_failed",
        detail: "offline",
      });
      let attempts = 0;
      const fiber = yield* Effect.forkChild(
        runSandboxBoot(
          {
            stateDir,
            statusPath: NodePath.join(stateDir, "status.json"),
            serverArgs: ["--port", "3773"],
            serverPort: 3773,
            backupToken: "test",
            backupCredentialsUrl: "https://backup.example.test",
          },
          {
            dbExists: () => Effect.succeed(true),
            writeStatus: () => Effect.void,
            fetchBackupTarget: () =>
              Effect.suspend(() =>
                ++attempts === 1 ? Effect.fail(offline) : Effect.succeed(TEST_CREDS),
              ),
            restoreFiles: () => Effect.die("unexpected restore"),
            runCommand: () => Effect.die("unexpected restore command"),
            probeServerReady: () => Effect.succeed(true),
            startLongLived: () => Effect.succeed({ exited: Effect.never }),
            syncFiles: (target) => backup.sync(target).pipe(Effect.orDie),
            awaitShutdownSignal: Deferred.await(shutdown),
          },
        ),
      );
      yield* fs.writeFileString(settings, '{"v":1}');
      yield* TestClock.adjust("2 seconds");
      expect(yield* Deferred.await(uploading)).toBe('{"v":1}');
      yield* fs.writeFileString(settings, '{"v":2}');
      yield* Deferred.succeed(shutdown, undefined);
      yield* Fiber.join(fiber);
      expect(yield* Deferred.isDone(interrupted)).toBe(true);
      expect(puts).toBe(2);
      expect(new TextDecoder().decode(r2.objects.get("env-1/files/settings.json"))).toBe('{"v":2}');
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
