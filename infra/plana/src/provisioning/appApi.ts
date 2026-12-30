import * as ByteSize from "effect/ByteSize";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { companyFileId } from "../projectFiles.ts";
import { fileOperations, readAppFile } from "./appFiles.ts";
import { Executor, OrgId, Stage, Storage, signedAppFields, type Runtime } from "./model.ts";
import { search, type RegistryClient } from "./propertyRegistry.ts";

const command = Schema.Union([
  Schema.Struct({ ...signedAppFields, ...search.fields }),
  ...fileOperations,
]);
const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(command));
export const parseAppRequest = (message: string) =>
  parse(message).pipe(Effect.map((input) => ({ message, input })));
const envelope = HttpServerRequest.schemaBodyJson(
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
const unavailable = HttpServerResponse.empty({ status: 503 });
const decodeBytes = Schema.decodeSync(Schema.Uint8ArrayFromBase64Url);

export const authenticateAppRequest = Effect.fn("AppApi.authenticate")(function* (
  { message, input }: Effect.Success<ReturnType<typeof parseAppRequest>>,
  signature: string,
  app: string,
  publicKey: string,
  now: number,
) {
  if (input.app !== app || Math.abs(input.timestamp - now) > 60_000)
    return yield* Effect.fail("Invalid request");
  const valid = yield* Effect.tryPromise({
    try: async () => {
      const key = await crypto.subtle.importKey(
        "raw",
        Uint8Array.from(decodeBytes(publicKey)),
        "Ed25519",
        false,
        ["verify"],
      );
      return crypto.subtle.verify(
        "Ed25519",
        key,
        Uint8Array.from(decodeBytes(signature)),
        new TextEncoder().encode(message),
      );
    },
    catch: () => "Invalid signature",
  });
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
    const body = yield* envelope.pipe(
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
    const { app } = input;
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
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.orElseSucceed(() => denied),
);
