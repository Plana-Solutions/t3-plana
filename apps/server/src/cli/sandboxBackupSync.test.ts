// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { makeSandboxBackupSync } from "./sandboxBackupSync.ts";

const TestLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);

vi.mock(import("node:fs/promises"), async (original) => ({ ...(await original()) }));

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

  it.effect("skips warm attachment reads until shutdown verifies the contents", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const path = NodePath.join(stateDir, "attachments", "file.pdf");
      NodeFS.mkdirSync(NodePath.dirname(path));
      NodeFS.writeFileSync(path, "old");
      const metadata = NodeFS.lstatSync(path, { bigint: true });
      metadata.dev = 1n;
      metadata.ino = 2n;
      metadata.ctimeNs = 1_000_000_001n;
      yield* TestClock.setTime(5_000);
      using _stat = vi.spyOn(NodeFSP, "lstat").mockResolvedValue(metadata);
      using read = vi.spyOn(fs, "readFile");
      const r2 = makeFakeR2();
      const backup = yield* makeSandboxBackupSync(stateDir).pipe(
        Effect.provideService(HttpClient.HttpClient, r2.httpClient),
      );
      const reads = () => read.mock.calls.filter(([name]) => name === path).length;
      yield* backup.sync(TEST_CREDS);
      expect(reads()).toBe(1);
      yield* backup.sync(TEST_CREDS);
      expect(reads()).toBe(1);
      NodeFS.writeFileSync(path, "new");
      yield* backup.sync(TEST_CREDS, "shutdown");
      expect(reads()).toBe(2);
      expect(new TextDecoder().decode(r2.objects.get("env-1/files/attachments/file.pdf"))).toBe(
        "new",
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect(
    "retries a replaced attachment and catches same-size rewrites with a restored mtime",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const path = NodePath.join(stateDir, "attachments", "file.tmp");
        NodeFS.mkdirSync(NodePath.dirname(path));
        const write = (target: string, value: string) => {
          NodeFS.writeFileSync(target, value);
          NodeFS.utimesSync(target, 1, 1);
        };
        const r2 = makeFakeR2();
        let offline = false;
        const client = HttpClient.make((request) =>
          offline
            ? Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 403 })),
              )
            : r2.httpClient.execute(request),
        );
        const backup = yield* makeSandboxBackupSync(stateDir).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        write(path, "old");
        yield* TestClock.setTime(Math.ceil(NodeFS.statSync(path).ctimeMs) + 3_000);
        yield* backup.sync(TEST_CREDS);
        write(path + ".part", "new");
        NodeFS.renameSync(path + ".part", path);
        offline = true;
        expect((yield* Effect.flip(backup.sync(TEST_CREDS))).operation).toBe("put");
        offline = false;
        yield* backup.sync(TEST_CREDS);
        const key = "env-1/files/attachments/file.tmp";
        expect(new TextDecoder().decode(r2.objects.get(key))).toBe("new");

        yield* TestClock.setTime(Math.floor(NodeFS.statSync(path).ctimeMs));
        yield* backup.sync(TEST_CREDS);
        write(path, "end");
        yield* backup.sync(TEST_CREDS);
        expect(new TextDecoder().decode(r2.objects.get(key))).toBe("end");
        NodeFS.unlinkSync(path);
        yield* backup.sync(TEST_CREDS);
        expect(r2.objects.has(key)).toBe(false);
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
});
