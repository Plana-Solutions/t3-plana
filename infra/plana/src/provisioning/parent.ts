import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

import { sign } from "@distilled.cloud/aws4signer";
import { R2 } from "@alchemy.run/cloudflare";
import { companyFileId, projectFilesPrefix, projectOutputsPrefix } from "../projectFiles.ts";
import { readSecret } from "../infisical.ts";
import { ParentSecret, type Runtime } from "./model.ts";

const parentSecret = Schema.decodeUnknownEffect(ParentSecret);

// The Worker identity can only read /plana-parents in its own stage.
export const readParent = Effect.fn("Provisioning.readParent")(
  function* (
    { orgId, stage, storage }: Pick<Runtime, "orgId" | "stage" | "storage">,
    token: Redacted.Redacted<string>,
  ) {
    const name = `R2_${(yield* companyFileId(orgId)).toUpperCase()}`;
    if (name !== storage.secret) return yield* Effect.fail("Invalid credential reference");
    const raw = yield* readSecret(token, {
      environment: stage,
      path: "/plana-parents",
      name,
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    );
    if (!raw) return yield* Effect.fail("Parent unavailable");
    const value = yield* parentSecret(raw);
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
    const grant = yield* R2.signTempCredentials(parent, {
      prefix,
      permission: "object-read-write",
    });
    const path = key.split("/").map(encodeURIComponent).join("/");
    const signed = yield* sign({
      method: "PUT",
      url: `${grant.endpoint}/${grant.bucketName}/${path}`,
      headers: { "if-none-match": "*", "content-type": contentType },
      service: "s3",
      region: "auto",
      accessKeyId: grant.accessKeyId,
      secretAccessKey: grant.secretAccessKey,
      sessionToken: grant.sessionToken,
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
    const prefix = projectOutputsPrefix(runtime.orgId);
    const grant = yield* R2.signTempCredentials(parent, {
      prefix,
      permission: "object-read-write",
    });
    const url = new URL(grant.endpoint + "/" + grant.bucketName);
    url.search = new URLSearchParams({
      "list-type": "2",
      prefix,
      "max-keys": "1",
    }).toString();
    const signed = yield* sign({
      url: url.href,
      service: "s3",
      region: "auto",
      accessKeyId: grant.accessKeyId,
      secretAccessKey: grant.secretAccessKey,
      sessionToken: grant.sessionToken,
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
