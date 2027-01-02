import { PLANA_UPLOAD_MAX_BYTES } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import { provideOutboundHttp } from "./parent.ts";
import * as ByteSize from "effect/ByteSize";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { matchesStorage } from "./storage.ts";
import { fileOperations, readAppFile } from "./appFiles.ts";
import { Executor, OrgId, Stage, Storage, signedAppFields, type Runtime } from "./model.ts";
import { search, type RegistryClient } from "./propertyRegistry.ts";

const command = Schema.Union([
  Schema.Struct({ ...signedAppFields, ...search.fields }),
  Schema.Struct({
    ...signedAppFields,
    operation: Schema.Literal("upload"),
    folder: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
    size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: PLANA_UPLOAD_MAX_BYTES })),
  }),
  ...fileOperations,
]);
const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(command));
export const parseAppRequest = (message: string) =>
  parse(message).pipe(Effect.map((input) => ({ message, input })));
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
const unavailable = HttpServerResponse.empty({ status: 503 });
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

export const authenticateAppRequest = Effect.fn("AppApi.authenticate")(function* (
  { message, input }: Effect.Success<ReturnType<typeof parseAppRequest>>,
  signature: string,
  app: string,
  publicKey: string,
  now: number,
) {
  if (input.app !== app || Math.abs(input.timestamp - now) > 60_000)
    return yield* Effect.fail("Invalid request");
  const valid = yield* verifyEd25519(publicKey, signature, message);
  if (!valid) return yield* Effect.fail("Invalid signature");
  return input;
});

export const appApi = Effect.fn("AppApi.fetch")(
  function* (
    db: Cloudflare.D1.QueryDatabaseClient,
    stage: string,
    token: Redacted.Redacted<string>,
    runtimeFor: (id: string) => Effect.Effect<Runtime | null>,
    registry?: RegistryClient,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== "POST") return denied;
    const body = yield* HttpServerRequest.schemaBodyJson(Envelope).pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(16)),
    );
    const signed = yield* parseAppRequest(body.message);
    const lookup = yield* db
      .prepare(
        "SELECT org_id AS orgId,executor,storage,step,blocked FROM plana_provisioning WHERE app_id=?",
      )
      .bind(signed.input.app)
      .first()
      .pipe(Effect.result);
    if (lookup._tag === "Failure") return unavailable;
    const row = yield* assignment(lookup.success);
    if (!row.executor.fileKey) return denied;
    const input = yield* authenticateAppRequest(
      signed,
      body.signature,
      row.executor.app,
      row.executor.fileKey,
      yield* Clock.currentTimeMillis,
    );
    if (input.operation === "upload") return denied;
    const { app } = input;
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
    if (input.operation === "lookup") {
      if (
        !ready ||
        !registry ||
        !registry.apps.has(app) ||
        registry.production !== (environment === "prod")
      )
        return denied;
      const result = yield* registry.lookup(input).pipe(Effect.result);
      if (result._tag === "Failure") {
        if (
          result.failure === "Selection outside search results" ||
          result.failure === "Missing property"
        )
          return HttpServerResponse.empty({ status: 400 });
        yield* Effect.logWarning("Property registry lookup failed", input.kind);
        return unavailable;
      }
      return HttpServerResponse.jsonUnsafe(result.success, {
        headers: { "cache-control": "no-store" },
      });
    }
    return yield* readAppFile(token, environment, row, ready, input).pipe(
      Effect.catch((error) =>
        Effect.succeed(error === "Wrong company reader" ? denied : unavailable),
      ),
    );
  },
  provideOutboundHttp,
  Effect.orElseSucceed(() => denied),
);
