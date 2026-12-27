import { PLANA_UPLOAD_MAX_BYTES } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { presign } from "@distilled.cloud/aws4signer";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { orgPrefix } from "../projectFiles.ts";
import { Executor, OrgId, Stage, Storage, type Runtime } from "./model.ts";
import { provideOutboundHttp } from "./parent.ts";
import { matchesStorage, readFileCredential } from "./storage.ts";

const common = { app: Executor.fields.app, timestamp: Schema.Int };
const command = Schema.Union([
  Schema.Struct({
    ...common,
    operation: Schema.Literal("upload"),
    folder: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
    size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: PLANA_UPLOAD_MAX_BYTES })),
  }),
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
export const Envelope = Schema.Struct({
  message: Schema.String.check(Schema.isMaxLength(8192)),
  signature: Schema.String.check(Schema.isPattern(/^[\w-]{86}$/)),
});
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
const signatureLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

const verifyEd25519 = Effect.fn("AppFiles.verifyEd25519")(
  function* (publicKey: string, signature: string, message: string) {
    const key = yield* Signature.publicKey(
      Signature.ed25519,
      yield* Effect.fromResult(Base64Url.decode(publicKey)),
    );
    return yield* (yield* Signature.Signature).verify(
      key,
      yield* Effect.fromResult(Base64Url.decode(signature)),
      new TextEncoder().encode(message),
    );
  },
  Effect.provide(signatureLayer),
  Effect.mapError(() => "Invalid signature"),
);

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
  const valid = yield* verifyEd25519(publicKey, signature, message);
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
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== "POST") return denied;
    const body = yield* HttpServerRequest.schemaBodyJson(Envelope).pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(16)),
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
    if (input.operation === "upload") return denied;
    const environment = yield* stageOf(stage);
    if (!(yield* matchesStorage({ orgId: row.orgId, stage: environment, storage: row.storage })))
      return denied;
    const active = yield* runtimeFor(row.orgId);
    const ready =
      active?.executor.app === app &&
      active.executor.fileKey === row.executor.fileKey &&
      active.storage.bucket === row.storage.bucket &&
      active.storage.reader === row.storage.reader;
    if (!ready && (row.step !== "verify" || row.blocked !== null)) return denied;
    if (input.operation === "scope") return reply(orgPrefix(row.orgId));
    const path = input.operation === "list" ? input.prefix : input.key;
    if (!allowedFilePath(row.orgId, path, input.operation === "list", ready)) return denied;
    const reader = yield* provideOutboundHttp(
      readFileCredential(token, environment, row.orgId, row.storage),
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
