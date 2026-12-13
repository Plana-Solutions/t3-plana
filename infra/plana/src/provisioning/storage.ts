import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { companyFileId, orgPrefix } from "../projectFiles.ts";
import { projectId, Storage, type ProvisioningConfig, type Stage } from "./model.ts";

const READ_PERMISSION_NAME = "Workers R2 Storage Bucket Item Read";
const WRITE_PERMISSION_NAME = "Workers R2 Storage Bucket Item Write";
const READ_PERMISSION_ID = "6a018a9f2fc74eb6b293b0c548f38b39";
const WRITE_PERMISSION_ID = "2efd5506f9c8494dacb1fa10a3e7d5b6";

const tokenName = (stage: Stage, id: string, role: "reader" | "parent") =>
  `plana-${stage}-${id}-${role}`;
const bucketResource = (account: string, bucket: string) =>
  `com.cloudflare.edge.r2.bucket.${account}_eu_${bucket}`;
const euEndpoint = (account: string) => `https://${account}.eu.r2.cloudflarestorage.com`;

const TokenPage = Schema.Struct({
  result_info: Schema.Struct({ total_pages: Schema.Int }),
  result: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      id: Schema.String,
      status: Schema.String,
      policies: Schema.Array(
        Schema.Struct({
          effect: Schema.String,
          resources: Schema.Record(Schema.String, Schema.Unknown),
          permission_groups: Schema.Array(Schema.Struct({ name: Schema.String })),
        }),
      ),
    }),
  ),
});

const CreatedToken = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({
    id: Schema.NonEmptyString,
    value: Schema.NonEmptyString,
  }),
});

const BucketResponse = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({
    name: Schema.NonEmptyString,
    jurisdiction: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});

const SecretEnvelope = Schema.Struct({
  secret: Schema.Struct({ secretValue: Schema.NonEmptyString }),
});

const ReaderSecret = Schema.fromJsonString(
  Schema.Struct({
    R2_ENDPOINT: Schema.NonEmptyString,
    R2_BUCKET: Schema.NonEmptyString,
    R2_ORG_PREFIX: Schema.NonEmptyString,
    R2_ACCESS_KEY_ID: Schema.NonEmptyString,
    R2_SECRET_ACCESS_KEY: Schema.NonEmptyString,
  }),
);

const ParentSecret = Schema.fromJsonString(
  Schema.Struct({
    orgId: Schema.NonEmptyString,
    endpoint: Schema.NonEmptyString,
    bucketName: Schema.NonEmptyString,
    region: Schema.Literal("auto"),
    accessKeyId: Schema.NonEmptyString,
    secretAccessKey: Schema.NonEmptyString,
  }),
);

const parseTokenPage = HttpClientResponse.schemaBodyJson(TokenPage);
const parseCreatedToken = HttpClientResponse.schemaBodyJson(CreatedToken);
const parseBucket = HttpClientResponse.schemaBodyJson(BucketResponse);
const parseSecretEnvelope = Schema.decodeUnknownEffect(SecretEnvelope);
const decodeReaderSecret = Schema.decodeUnknownOption(ReaderSecret);
const decodeParentSecret = Schema.decodeUnknownOption(ParentSecret);
const encodeReaderSecret = Schema.encodeEffect(ReaderSecret);
const encodeParentSecret = Schema.encodeEffect(ParentSecret);
const decodeStorage = Schema.decodeUnknownEffect(Storage);

const sha256Hex = (value: string) =>
  Effect.promise(async () => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });

export type StorageConfig = Pick<
  ProvisioningConfig,
  "accountId" | "cloudflareToken" | "infisicalToken"
>;

const cfRequest = (
  token: Redacted.Redacted<string>,
  request: HttpClientRequest.HttpClientRequest,
) => request.pipe(HttpClientRequest.bearerToken(Redacted.value(token)), HttpClient.execute);

const infisicalSecret = Effect.fn("Storage.infisicalSecret")(function* (
  token: Redacted.Redacted<string>,
  stage: Stage,
  path: "/executor-files" | "/plana-parents",
  name: string,
  create?: string,
) {
  const params = { projectId, environment: stage, secretPath: path };
  const url = `https://eu.infisical.com/api/v4/secrets/${name}`;
  const request =
    create === undefined
      ? HttpClientRequest.get(url).pipe(
          HttpClientRequest.setUrlParams({ ...params, expandSecretReferences: false }),
        )
      : HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            ...params,
            secretValue: create,
            skipMultilineEncoding: true,
          }),
        );
  const response = yield* request.pipe(
    HttpClientRequest.bearerToken(Redacted.value(token)),
    HttpClient.execute,
  );
  if (response.status === 404 && create === undefined) return null;
  if (response.status !== 200 && response.status !== 201) {
    return yield* Effect.fail("Secret unavailable");
  }
  return (yield* parseSecretEnvelope(yield* response.json)).secret.secretValue;
});

const ensureEuBucket = Effect.fn("Storage.ensureEuBucket")(function* (
  config: StorageConfig,
  bucketName: string,
) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/r2/buckets`;
  const existing = yield* cfRequest(
    config.cloudflareToken,
    HttpClientRequest.get(`${base}/${bucketName}`).pipe(
      HttpClientRequest.setHeader("cf-r2-jurisdiction", "eu"),
    ),
  );
  if (existing.status === 200) {
    const parsed = yield* parseBucket(existing);
    if (parsed.result.name !== bucketName || parsed.result.jurisdiction !== "eu") {
      return yield* Effect.fail("Bucket jurisdiction mismatch");
    }
    return bucketName;
  }
  if (existing.status !== 404) return yield* Effect.fail("Bucket lookup failed");
  const created = yield* cfRequest(
    config.cloudflareToken,
    HttpClientRequest.post(base).pipe(
      HttpClientRequest.setHeader("cf-r2-jurisdiction", "eu"),
      HttpClientRequest.bodyJsonUnsafe({ name: bucketName }),
    ),
  );
  if (created.status !== 200 && created.status !== 201) {
    return yield* Effect.fail("Bucket creation failed");
  }
  const parsed = yield* parseBucket(created);
  if (parsed.result.name !== bucketName || parsed.result.jurisdiction !== "eu") {
    return yield* Effect.fail("Bucket jurisdiction mismatch");
  }
  return bucketName;
});

const inventory = Effect.fn("Storage.inventory")(function* (
  config: Pick<StorageConfig, "accountId" | "cloudflareToken">,
) {
  const tokens = new Map<string, (typeof TokenPage.Type)["result"][number]>();
  for (let page = 1; ; page++) {
    const data = yield* cfRequest(
      config.cloudflareToken,
      HttpClientRequest.get(
        `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/tokens`,
      ).pipe(HttpClientRequest.setUrlParams({ page, per_page: 1000 })),
    ).pipe(Effect.flatMap(parseTokenPage));
    for (const token of data.result) tokens.set(token.id, token);
    if (page >= data.result_info.total_pages) break;
  }
  return { account: config.accountId, tokens: [...tokens.values()] };
});

export const verifyAccess = Effect.fn("Storage.verifyAccess")(function* (
  config: Pick<StorageConfig, "accountId" | "cloudflareToken">,
  storage: Storage,
) {
  const { account, tokens } = yield* inventory(config);
  for (const role of ["reader", "parent"] as const) {
    const token = tokens.find((x) => x.id === storage[role]);
    const policy = token?.policies[0];
    const expected =
      role === "reader" ? [READ_PERMISSION_NAME] : [READ_PERMISSION_NAME, WRITE_PERMISSION_NAME];
    const resource = bucketResource(account, storage.bucket);
    if (
      storage.account !== account ||
      token?.status !== "active" ||
      token.policies.length !== 1 ||
      policy?.effect !== "allow" ||
      Object.keys(policy.resources).length !== 1 ||
      policy.resources[resource] !== "*" ||
      policy.permission_groups.length !== expected.length ||
      !expected.every((name) => policy.permission_groups.some((group) => group.name === name))
    ) {
      return yield* Effect.fail("Token policy mismatch");
    }
  }
});

const matchesSavedSecret = (
  role: "reader" | "parent",
  raw: string,
  expected: { account: string; bucket: string; orgId: string; tokenId: string },
) => {
  const endpoint = euEndpoint(expected.account);
  if (role === "reader") {
    const parsed = decodeReaderSecret(raw);
    return (
      parsed._tag === "Some" &&
      parsed.value.R2_ENDPOINT === endpoint &&
      parsed.value.R2_BUCKET === expected.bucket &&
      parsed.value.R2_ORG_PREFIX === orgPrefix(expected.orgId) &&
      parsed.value.R2_ACCESS_KEY_ID === expected.tokenId
    );
  }
  const parsed = decodeParentSecret(raw);
  return (
    parsed._tag === "Some" &&
    parsed.value.orgId === expected.orgId &&
    parsed.value.endpoint === endpoint &&
    parsed.value.bucketName === expected.bucket &&
    parsed.value.accessKeyId === expected.tokenId
  );
};

export const provisionStorage = Effect.fn("Storage.provision")(function* (
  config: StorageConfig,
  input: { readonly orgId: string; readonly stage: Stage },
) {
  const id = yield* companyFileId(input.orgId);
  const bucket = `plana-files-${input.stage}-${id}`;
  const secret = `R2_${id.toUpperCase()}`;
  yield* ensureEuBucket(config, bucket);
  const { tokens } = yield* inventory(config);

  const ensureRole = Effect.fn("Storage.ensureRole")(function* (role: "reader" | "parent") {
    const name = tokenName(input.stage, id, role);
    const path = role === "reader" ? "/executor-files" : "/plana-parents";
    const matches = tokens.filter((t) => t.name === name);
    const saved = yield* infisicalSecret(config.infisicalToken, input.stage, path, secret);
    // Cloudflare returns the token value only once. Reuse only when Cloudflare
    // and Infisical agree on the exact token; stop on any partial/duplicate state.
    if (matches.length === 1 && saved !== null) {
      const existing = matches[0]!;
      if (
        !matchesSavedSecret(role, saved, {
          account: config.accountId,
          bucket,
          orgId: input.orgId,
          tokenId: existing.id,
        })
      ) {
        return yield* Effect.fail("Ambiguous one-time token");
      }
      return existing.id;
    }
    if (matches.length !== 0 || saved !== null) {
      return yield* Effect.fail("Ambiguous one-time token");
    }

    const permissionGroups =
      role === "reader"
        ? [{ id: READ_PERMISSION_ID }]
        : [{ id: READ_PERMISSION_ID }, { id: WRITE_PERMISSION_ID }];
    const response = yield* cfRequest(
      config.cloudflareToken,
      HttpClientRequest.post(
        `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/tokens`,
      ).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          name,
          policies: [
            {
              effect: "allow",
              permission_groups: permissionGroups,
              resources: { [bucketResource(config.accountId, bucket)]: "*" },
            },
          ],
        }),
      ),
    );
    if (response.status !== 200 && response.status !== 201) {
      return yield* Effect.fail("Token creation failed");
    }
    const created = (yield* parseCreatedToken(response)).result;
    const secretAccessKey = yield* sha256Hex(created.value);
    const endpoint = euEndpoint(config.accountId);
    const payload =
      role === "reader"
        ? yield* encodeReaderSecret({
            R2_ENDPOINT: endpoint,
            R2_BUCKET: bucket,
            R2_ORG_PREFIX: orgPrefix(input.orgId),
            R2_ACCESS_KEY_ID: created.id,
            R2_SECRET_ACCESS_KEY: secretAccessKey,
          })
        : yield* encodeParentSecret({
            orgId: input.orgId,
            endpoint,
            bucketName: bucket,
            region: "auto",
            accessKeyId: created.id,
            secretAccessKey,
          });
    yield* infisicalSecret(config.infisicalToken, input.stage, path, secret, payload);
    return created.id;
  });

  const reader = yield* ensureRole("reader");
  const parent = yield* ensureRole("parent");
  const result = yield* decodeStorage({
    bucket,
    account: config.accountId,
    reader,
    parent,
    secret,
  });
  yield* verifyAccess(config, result);
  return result;
});
