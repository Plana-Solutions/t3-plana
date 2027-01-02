import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

import { sign } from "@distilled.cloud/aws4signer";
import * as S3 from "@distilled.cloud/s3";
import { Credentials as S3Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import { R2 } from "@alchemy.run/cloudflare";
import {
  companyFileId,
  companyFileSecretName,
  euR2Endpoint,
  projectFilesPrefix,
  projectOutputsPrefix,
} from "../projectFiles.ts";
import { readSecret } from "../infisical.ts";
import { ParentSecret, type Runtime, type Storage } from "./model.ts";

const decodeParentSecret = Schema.decodeUnknownOption(ParentSecret);

export const parentCredentialFor = (
  raw: unknown,
  orgId: string,
  storage: Pick<Storage, "account" | "bucket" | "parent">,
) =>
  decodeParentSecret(raw).pipe(
    Option.filter(
      (parent) =>
        parent.orgId === orgId &&
        parent.bucketName === storage.bucket &&
        parent.accessKeyId === storage.parent &&
        parent.endpoint === euR2Endpoint(storage.account),
    ),
  );

export const provideOutboundHttp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

// The Worker identity can only read /plana-parents in its own stage.
export const readParent = Effect.fn("Provisioning.readParent")(
  function* (
    { orgId, stage, storage }: Pick<Runtime, "orgId" | "stage" | "storage">,
    token: Redacted.Redacted<string>,
  ) {
    const name = companyFileSecretName(yield* companyFileId(orgId));
    if (name !== storage.secret) return yield* Effect.fail("Invalid credential reference");
    const raw = yield* readSecret(token, {
      environment: stage,
      path: "/plana-parents",
      name,
    }).pipe(provideOutboundHttp);
    if (storage.parent === storage.reader) return undefined;
    return Option.getOrUndefined(parentCredentialFor(raw, orgId, storage));
  },
  Effect.catchCause(() => Effect.undefined),
);

type Grant = Effect.Success<ReturnType<typeof R2.signTempCredentials>>;

const withGrant = <A, E>(
  grant: Grant,
  effect: Effect.Effect<A, E, S3Credentials | HttpClient.HttpClient>,
) =>
  effect.pipe(
    Effect.provideService(
      S3Credentials,
      Effect.succeed({
        accessKeyId: Redacted.make(grant.accessKeyId),
        secretAccessKey: grant.secretAccessKey,
        sessionToken: grant.sessionToken,
        region: "auto",
      }),
    ),
    Effect.provideService(Endpoint, Effect.succeed(grant.endpoint.replace(/\/+$/, ""))),
    provideOutboundHttp,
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
    // Signed by hand: the S3 client's FetchHttpClient re-wraps stream bodies without a length,
    // which R2 rejects, and buffering a whole folder can exhaust the isolate.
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
    const response = yield* HttpClientRequest.put(signed.url, {
      body: HttpBody.raw(body ?? new Uint8Array(), { contentType }),
      headers: signed.headers,
    }).pipe(HttpClient.execute, provideOutboundHttp);
    if (response.status === 412 || response.status === 409) return 409;
    return response.status === 200 ? 201 : 502;
  },
  Effect.catchCause(() => Effect.succeed(502)),
);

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
    yield* withGrant(
      grant,
      S3.listObjectsV2({ Bucket: grant.bucketName, Prefix: prefix, MaxKeys: 1 }),
    );
    return true;
  },
  Effect.catchCause(() => Effect.succeed(false)),
);
