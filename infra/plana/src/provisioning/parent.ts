import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

import { sign } from "@distilled.cloud/aws4signer";
import * as Clock from "effect/Clock";
import { mintR2PrefixCredentials } from "../sandboxBackup.ts";
import { companyFileId, projectFilesPrefix, projectOutputsPrefix } from "../projectFiles.ts";
import { projectId, type Runtime } from "./model.ts";

const parentResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    secret: Schema.Struct({
      secretValue: Schema.fromJsonString(
        Schema.Struct({
          orgId: Schema.String,
          bucketName: Schema.String,
          accessKeyId: Schema.String,
          endpoint: Schema.String,
          secretAccessKey: Schema.NonEmptyString,
          region: Schema.Literal("auto"),
        }),
      ),
    }),
  }),
);

// The Worker identity can only read /plana-parents in its own stage.
export const readParent = Effect.fn("Provisioning.readParent")(
  function* (
    { orgId, stage, storage }: Pick<Runtime, "orgId" | "stage" | "storage">,
    token: Redacted.Redacted<string>,
  ) {
    const name = `R2_${(yield* companyFileId(orgId)).toUpperCase()}`;
    if (name !== storage.secret) return yield* Effect.fail("Invalid credential reference");
    const url = new URL(`https://eu.infisical.com/api/v4/secrets/${name}`);
    url.search = new URLSearchParams({
      projectId,
      environment: stage,
      secretPath: "/plana-parents",
      expandSecretReferences: "false",
    }).toString();
    const response = yield* HttpClientRequest.get(url).pipe(
      HttpClientRequest.bearerToken(Redacted.value(token)),
      HttpClient.execute,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    );
    if (response.status !== 200) return yield* Effect.fail("Parent unavailable");
    const {
      secret: { secretValue: value },
    } = yield* parentResponse(yield* response.json);
    if (
      value.orgId !== orgId ||
      value.bucketName !== storage.bucket ||
      value.accessKeyId !== storage.parent ||
      value.accessKeyId === storage.reader ||
      value.endpoint !== `https://${storage.account}.eu.r2.cloudflarestorage.com`
    ) {
      return yield* Effect.fail("Credential mismatch");
    }
    return value;
  },
  Effect.catchCause(() => Effect.undefined),
);

export const uploadOriginal = Effect.fn("Provisioning.uploadOriginal")(
  function* (
    parent: NonNullable<Effect.Success<ReturnType<typeof readParent>>>,
    key: string,
    body: ReadableStream<Uint8Array> | null,
    contentType: string,
  ) {
    const prefix = projectFilesPrefix(parent.orgId);
    if (!key.startsWith(prefix)) return 403;
    const grant = yield* mintR2PrefixCredentials(
      parent,
      prefix,
      "object-read-write",
      yield* Clock.currentTimeMillis,
    );
    const path = key.split("/").map(encodeURIComponent).join("/");
    const signed = yield* sign({
      method: "PUT",
      url: `${grant.Endpoint}/${grant.Bucket}/${path}`,
      headers: { "if-none-match": "*", "content-type": contentType },
      service: "s3",
      region: "auto",
      accessKeyId: grant.AccessKeyId,
      secretAccessKey: Redacted.make(grant.SecretAccessKey),
      sessionToken: Redacted.make(grant.Token),
    });
    // Keep the incoming fixed-length stream intact. Buffering a whole folder can exhaust the isolate.
    const response = yield* HttpClientRequest.put(signed.url, {
      body: HttpBody.raw(body ?? new Uint8Array(), { contentType }),
      headers: signed.headers,
    }).pipe(
      HttpClient.execute,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    );
    if (response.status === 412 || response.status === 409) return 409;
    return response.status === 200 ? 201 : 502;
  },
  Effect.catchCause(() => Effect.succeed(502)),
);

// Prove the same short-lived grant path as the sandbox. A configured
// binding or a Cloudflare token record does not establish access to R2.
export const checkParent = Effect.fn("Provisioning.checkParent")(
  function* (
    runtime: Pick<Runtime, "orgId" | "stage" | "storage">,
    token: Redacted.Redacted<string>,
  ) {
    const parent = yield* readParent(runtime, token);
    if (!parent) return false;
    const grant = yield* mintR2PrefixCredentials(
      parent,
      projectOutputsPrefix(runtime.orgId),
      "object-read-write",
      yield* Clock.currentTimeMillis,
    );
    const url = new URL(grant.Endpoint + "/" + grant.Bucket);
    url.search = new URLSearchParams({
      "list-type": "2",
      prefix: grant.Prefix,
      "max-keys": "1",
    }).toString();
    const signed = yield* sign({
      url: url.href,
      service: "s3",
      region: "auto",
      accessKeyId: grant.AccessKeyId,
      secretAccessKey: Redacted.make(grant.SecretAccessKey),
      sessionToken: Redacted.make(grant.Token),
    });
    const res = yield* HttpClientRequest.get(signed.url).pipe(
      HttpClientRequest.setHeaders(signed.headers),
      HttpClient.execute,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    );
    return res.status === 200;
  },
  Effect.catchCause(() => Effect.succeed(false)),
);
