import * as ByteSize from "effect/ByteSize";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { presign } from "@distilled.cloud/aws4signer";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { companyFileId, orgPrefix } from "../projectFiles.ts";
import { Executor, OrgId, Stage, Storage, type Runtime } from "./model.ts";
import { lookup, searchFields, type RegistryClient } from "./propertyRegistry.ts";
import { readFileCredential } from "./storage.ts";

const common = { app: Executor.fields.app, timestamp: Schema.Int };
const command = Schema.Union([
  Schema.Struct({ ...common, ...searchFields }),
  Schema.Struct({ ...common, operation: Schema.Literal("scope") }),
  Schema.Struct({
    ...common,
    operation: Schema.Literal("list"),
    prefix: Schema.String,
    token: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    ...common,
    operation: Schema.Literal("get"),
    key: Schema.String,
    expires: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 900 })),
  }),
]);
const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(command));
const envelope = Schema.decodeUnknownEffect(
  Schema.Struct({
    message: Schema.String.check(Schema.isMaxLength(8192)),
    signature: Schema.String.check(Schema.isPattern(/^[\w-]{86}$/)),
  }),
);
const assignment = Schema.decodeUnknownEffect(
  Schema.Struct({
    orgId: OrgId,
    executor: Schema.fromJsonString(Executor),
    storage: Schema.fromJsonString(Storage),
    step: Schema.String,
    blocked: Schema.NullOr(Schema.String),
  }),
);
const stageOf = Schema.decodeUnknownEffect(Stage);
const denied = HttpServerResponse.empty({ status: 403 });
const reply = (value: string) =>
  HttpServerResponse.jsonUnsafe({ value }, { headers: { "cache-control": "no-store" } });
const decodeBytes = (s: string) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

export const authenticateFileRequest = Effect.fn("AppFiles.authenticate")(function* (
  message: string,
  signature: string,
  app: string,
  publicKey: string,
  now: number,
) {
  const input = yield* parse(message);
  if (input.app !== app || Math.abs(input.timestamp - now) > 60_000)
    return yield* Effect.fail("Invalid request");
  const valid = yield* Effect.tryPromise({
    try: async () => {
      const key = await crypto.subtle.importKey("raw", decodeBytes(publicKey), "Ed25519", false, [
        "verify",
      ]);
      return crypto.subtle.verify(
        "Ed25519",
        key,
        decodeBytes(signature),
        new TextEncoder().encode(message),
      );
    },
    catch: () => "Invalid signature",
  });
  if (!valid) return yield* Effect.fail("Invalid signature");
  return input;
});

export function allowedFilePath(orgId: string, path: string, listing: boolean, ready: boolean) {
  const root = orgPrefix(orgId);
  if (!path.startsWith(root) || /[\\\u0000-\u001f]/.test(path)) return false;
  const relative = path.slice(root.length);
  if (
    !ready &&
    relative !== "files/plana-verification" &&
    !(listing && relative === "outputs/plana-verification")
  )
    return false;
  if (!/^(?:projects\/[a-z0-9][a-z0-9-]{0,36}[a-z0-9]\/)?(?:files|outputs)\//.test(relative))
    return false;
  return relative
    .split("/")
    .every(
      (part, index, parts) =>
        part !== "." && part !== ".." && (part !== "" || (listing && index === parts.length - 1)),
    );
}

export const fileApi = Effect.fn("AppFiles.fetch")(
  function* (
    db: Cloudflare.D1.QueryDatabaseClient,
    stage: string,
    token: Redacted.Redacted<string>,
    runtimeFor: (id: string) => Effect.Effect<Runtime | null>,
    registry?: RegistryClient,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== "POST") return denied;
    const body = yield* envelope(
      yield* request.json.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(16)),
      ),
    );
    const { app } = yield* parse(body.message);
    const row = yield* assignment(
      yield* db
        .prepare(
          "SELECT org_id AS orgId,executor,storage,step,blocked FROM plana_provisioning WHERE app_id=?",
        )
        .bind(app)
        .first(),
    );
    if (!row.executor.fileKey || row.executor.app !== app) return denied;
    const input = yield* authenticateFileRequest(
      body.message,
      body.signature,
      app,
      row.executor.fileKey,
      yield* Clock.currentTimeMillis,
    );
    const environment = yield* stageOf(stage);
    const id = yield* companyFileId(row.orgId);
    if (
      row.storage.bucket !== "plana-files-" + stage + "-" + id ||
      row.storage.secret !== "R2_" + id.toUpperCase()
    )
      return denied;
    const active = yield* runtimeFor(row.orgId);
    const ready =
      active?.executor.app === app &&
      active.executor.fileKey === row.executor.fileKey &&
      active.storage.bucket === row.storage.bucket &&
      active.storage.reader === row.storage.reader;
    if (!ready && (row.step !== "verify" || row.blocked !== null)) return denied;
    if (input.operation === "lookup") {
      if (
        !ready ||
        !registry ||
        !registry.apps.has(app) ||
        registry.production !== (environment === "prod")
      )
        return denied;
      const result = yield* lookup(registry, input).pipe(Effect.result);
      if (result._tag === "Failure") {
        yield* Effect.logWarning("Property registry lookup failed", input.kind);
        return HttpServerResponse.empty({ status: 503 });
      }
      return HttpServerResponse.jsonUnsafe(result.success, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (input.operation === "scope") return reply(orgPrefix(row.orgId));
    const path = input.operation === "list" ? input.prefix : input.key;
    if (!allowedFilePath(row.orgId, path, input.operation === "list", ready)) return denied;
    const reader = yield* readFileCredential(token, environment, row.orgId, row.storage).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    );
    const url = new URL(reader.R2_ENDPOINT + "/" + row.storage.bucket);
    if (input.operation === "list") {
      url.searchParams.set("list-type", "2");
      url.searchParams.set("max-keys", "100");
      url.searchParams.set("prefix", input.prefix);
      if (input.token) url.searchParams.set("continuation-token", input.token);
    } else url.pathname += "/" + input.key.split("/").map(encodeURIComponent).join("/");
    return reply(
      yield* presign({
        url: url.href,
        service: "s3",
        region: "auto",
        method: "GET",
        accessKeyId: row.storage.reader,
        secretAccessKey: Redacted.make(reader.R2_SECRET_ACCESS_KEY),
        expiresIn: input.operation === "list" ? 60 : input.expires,
      }),
    );
  },
  Effect.catchCause(() => Effect.succeed(denied)),
);
