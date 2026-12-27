import { resolvePermissionGroup, type PermissionGroupName } from "@alchemy.run/cloudflare/ApiToken";
import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import * as Retry from "@distilled.cloud/cloudflare/Retry";
import * as accounts from "@distilled.cloud/cloudflare/accounts";
import * as r2 from "@distilled.cloud/cloudflare/r2";
import { sha256 } from "alchemy/Util/sha256";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { parentCredentialFor } from "./parent.ts";
import { createSecret, readSecret } from "../infisical.ts";
import {
  companyExecutorKey,
  companyFileBucketName,
  companyFileId,
  companyFileSecretName,
  euR2Endpoint,
  orgPrefix,
} from "../projectFiles.ts";
import {
  ParentSecret,
  Storage,
  StorageBlock,
  type ProvisioningConfig,
  type Runtime,
  type Stage,
} from "./model.ts";

export const matchesStorage = Effect.fn("Storage.matchesStorage")(function* ({
  orgId,
  stage,
  storage,
}: Pick<Runtime, "orgId" | "stage" | "storage">) {
  const id = yield* companyFileId(orgId);
  return (
    storage.bucket === companyFileBucketName(stage, id) &&
    storage.secret === companyFileSecretName(id) &&
    storage.reader !== storage.parent
  );
});

const rolePermissions = (role: "reader" | "parent"): ReadonlyArray<PermissionGroupName> =>
  role === "reader"
    ? ["Workers R2 Storage Bucket Item Read"]
    : ["Workers R2 Storage Bucket Item Read", "Workers R2 Storage Bucket Item Write"];

const bucketResource = (account: string, bucket: string) =>
  `com.cloudflare.edge.r2.bucket.${account}_eu_${bucket}`;

const ReaderSecret = Schema.fromJsonString(
  Schema.Struct({
    R2_ENDPOINT: Schema.NonEmptyString,
    R2_BUCKET: Schema.NonEmptyString,
    R2_ORG_PREFIX: Schema.NonEmptyString,
    R2_ACCESS_KEY_ID: Schema.NonEmptyString,
    R2_SECRET_ACCESS_KEY: Schema.NonEmptyString,
  }),
);

const decodeReaderSecret = Schema.decodeUnknownOption(ReaderSecret);
const encodeReaderSecret = Schema.encodeEffect(ReaderSecret);
const encodeParentSecret = Schema.encodeEffect(ParentSecret);
const decodeStorage = Schema.decodeUnknownEffect(Storage);

export type StorageConfig = Pick<
  ProvisioningConfig,
  "accountId" | "cloudflareToken" | "infisicalToken"
>;

const storageFailure = (operation: typeof StorageBlock.Type) =>
  Effect.catch((error: { readonly _tag: string }) =>
    Effect.logError("Provisioning storage failed", {
      operation,
      error: error._tag,
      code: "code" in error && typeof error.code === "number" ? error.code : undefined,
    }).pipe(Effect.andThen(Effect.fail(operation))),
  );

const withCloudflare = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  config: Pick<StorageConfig, "cloudflareToken">,
) =>
  effect.pipe(
    Retry.none,
    Effect.provide(Credentials.fromApiToken({ apiToken: config.cloudflareToken })),
  );

export const infisicalSecret = Effect.fn("Provisioning.infisicalSecret")(function* (
  token: Redacted.Redacted<string>,
  stage: Stage,
  path: "/executor-files" | "/plana-parents" | "/executor-bots",
  name: string,
  create?: string,
) {
  const ref = { environment: stage, path, name };
  if (create !== undefined) {
    const applied = yield* createSecret(token, ref, create).pipe(
      storageFailure("Infisical secret creation"),
    );
    if (!applied) return yield* Effect.fail("Secret approval pending");
    return create;
  }
  const value = yield* readSecret(token, ref).pipe(storageFailure("Infisical secret lookup"));
  if (value === undefined || value === "") return yield* Effect.fail("Secret unavailable");
  return value;
});

const ensureEuBucket = Effect.fn("Storage.ensureEuBucket")(function* (
  accountId: string,
  bucketName: string,
) {
  const request = { accountId, bucketName, jurisdiction: "eu" } as const;
  const observed = yield* r2
    .getBucket(request)
    .pipe(
      Effect.catchTags({ NoSuchBucket: () => Effect.succeed(null) }),
      storageFailure("R2 bucket lookup"),
    );
  const bucket =
    observed ??
    (yield* r2
      .createBucket({ accountId, name: bucketName, jurisdiction: "eu" })
      .pipe(
        Effect.catchTags({ BucketAlreadyExists: () => r2.getBucket(request) }),
        storageFailure("R2 bucket creation"),
      ));
  if (bucket.name !== bucketName || bucket.jurisdiction !== "eu") {
    return yield* Effect.fail("Bucket jurisdiction mismatch");
  }
});

const checkAccess = Effect.fn("Storage.verifyAccess")(function* (
  account: string,
  storage: Storage,
) {
  for (const role of ["reader", "parent"] as const) {
    const token = yield* accounts
      .getToken({ accountId: account, tokenId: storage[role] })
      .pipe(storageFailure("Cloudflare token lookup"));
    const policy = token.policies?.[0];
    const expected = rolePermissions(role);
    const resource = bucketResource(account, storage.bucket);
    if (
      storage.account !== account ||
      token.id !== storage[role] ||
      token.status !== "active" ||
      token.policies?.length !== 1 ||
      policy?.effect !== "allow" ||
      Object.keys(policy.resources).length !== 1 ||
      policy.resources[resource] !== "*" ||
      policy.permissionGroups.length !== expected.length ||
      !expected.every((name) => policy.permissionGroups.some((group) => group.name === name))
    ) {
      return yield* Effect.fail("Token policy mismatch");
    }
  }
});

export const verifyAccess = (
  config: Pick<StorageConfig, "accountId" | "cloudflareToken">,
  storage: Storage,
) => withCloudflare(checkAccess(config.accountId, storage), config);

const readerCredentialFor = (
  raw: unknown,
  orgId: string,
  storage: Pick<Storage, "account" | "bucket" | "reader">,
) =>
  decodeReaderSecret(raw).pipe(
    Option.filter(
      (reader) =>
        reader.R2_ENDPOINT === euR2Endpoint(storage.account) &&
        reader.R2_BUCKET === storage.bucket &&
        reader.R2_ORG_PREFIX === orgPrefix(orgId) &&
        reader.R2_ACCESS_KEY_ID === storage.reader,
    ),
  );

export const provisionStorage = Effect.fn("Storage.provision")(function* (
  config: StorageConfig,
  input: { readonly orgId: string; readonly stage: Stage },
) {
  const id = yield* companyFileId(input.orgId);
  const bucket = companyFileBucketName(input.stage, id);
  const secret = companyFileSecretName(id);
  const key = companyExecutorKey(input.stage, id);
  const names = { reader: key + "-reader", parent: key + "-parent" };
  // Cloudflare lists the entire account. Keep both matching roles and any incomplete records.
  const tokens = yield* accounts.listTokens
    .items({ accountId: config.accountId, perPage: 1000 })
    .pipe(
      Stream.filter(
        ({ name, id }) => !id || !name || name === names.reader || name === names.parent,
      ),
      Stream.runCollect,
      storageFailure("Cloudflare token listing"),
    );
  if (tokens.some((token) => !token.id || !token.name))
    return yield* Effect.fail("Incomplete token inventory");

  const planRole = Effect.fn("Storage.planRole")(function* (role: "reader" | "parent") {
    const name = names[role];
    const path = role === "reader" ? "/executor-files" : "/plana-parents";
    const matches = new Set(tokens.filter((token) => token.name === name).map((token) => token.id));
    const saved = yield* infisicalSecret(config.infisicalToken, input.stage, path, secret);
    // Cloudflare returns the token value only once. Reuse only when Cloudflare
    // and Infisical agree on the exact token; stop on any partial/duplicate state.
    if (matches.size === 0 && saved === null) return createRole(role, name, path);
    const [tokenId] = matches;
    if (matches.size !== 1 || !tokenId || saved === null)
      return yield* Effect.fail("Ambiguous one-time token");
    const target = { account: config.accountId, bucket };
    const matchesSecret =
      role === "reader"
        ? Option.isSome(readerCredentialFor(saved, input.orgId, { ...target, reader: tokenId }))
        : Option.isSome(parentCredentialFor(saved, input.orgId, { ...target, parent: tokenId }));
    if (!matchesSecret) return yield* Effect.fail("Ambiguous one-time token");
    return Effect.succeed(tokenId);
  });

  const createRole = Effect.fn("Storage.createRole")(function* (
    role: "reader" | "parent",
    name: string,
    path: "/executor-files" | "/plana-parents",
  ) {
    const permissionGroups = rolePermissions(role).map(resolvePermissionGroup);
    const created = yield* accounts
      .createToken({
        accountId: config.accountId,
        name,
        policies: [
          {
            effect: "allow",
            permissionGroups,
            resources: { [bucketResource(config.accountId, bucket)]: "*" },
          },
        ],
      })
      .pipe(storageFailure("Cloudflare token creation"));
    if (!created.id || !created.value) return yield* Effect.fail("Ambiguous one-time token");
    const secretAccessKey = yield* sha256(
      Redacted.isRedacted(created.value) ? Redacted.value(created.value) : created.value,
    );
    const endpoint = euR2Endpoint(config.accountId);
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

  const reader = yield* planRole("reader");
  const parent = yield* planRole("parent");
  yield* ensureEuBucket(config.accountId, bucket);
  const result = yield* decodeStorage({
    bucket,
    account: config.accountId,
    reader: yield* reader,
    parent: yield* parent,
    secret,
  });
  yield* checkAccess(config.accountId, result);
  return result;
}, withCloudflare);

export const readFileCredential = Effect.fn("Storage.readFileCredential")(function* (
  token: Redacted.Redacted<string>,
  stage: Stage,
  orgId: string,
  storage: Storage,
) {
  const raw = yield* infisicalSecret(token, stage, "/executor-files", storage.secret);
  const parsed = readerCredentialFor(raw, orgId, storage);
  if (Option.isNone(parsed)) return yield* Effect.fail("Wrong company reader");
  return parsed.value;
});
