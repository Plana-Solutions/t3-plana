import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import * as Retry from "@distilled.cloud/cloudflare/Retry";
import * as accounts from "@distilled.cloud/cloudflare/accounts";
import * as r2 from "@distilled.cloud/cloudflare/r2";
import * as infisical from "@distilled.cloud/infisical";
import { sha256 } from "alchemy/Util/sha256";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { companyFileId, orgPrefix } from "../projectFiles.ts";
import {
  ParentSecret,
  projectId,
  Storage,
  StorageBlock,
  type ProvisioningConfig,
  type Stage,
} from "./model.ts";

const READ_PERMISSION_NAME = "Workers R2 Storage Bucket Item Read";
const WRITE_PERMISSION_NAME = "Workers R2 Storage Bucket Item Write";
const READ_PERMISSION_ID = "6a018a9f2fc74eb6b293b0c548f38b39";
const WRITE_PERMISSION_ID = "2efd5506f9c8494dacb1fa10a3e7d5b6";

const tokenName = (stage: Stage, id: string, role: "reader" | "parent") =>
  `plana-${stage}-${id}-${role}`;
const bucketResource = (account: string, bucket: string) =>
  `com.cloudflare.edge.r2.bucket.${account}_eu_${bucket}`;
const euEndpoint = (account: string) => `https://${account}.eu.r2.cloudflarestorage.com`;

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
const decodeParentSecret = Schema.decodeUnknownOption(ParentSecret);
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

const cloudflare = (config: Pick<StorageConfig, "cloudflareToken">) =>
  Credentials.fromApiToken({ apiToken: config.cloudflareToken });

// Distilled follows redirects itself even when Fetch uses manual redirects.
const noRedirects = Effect.updateService(
  HttpClient.HttpClient,
  HttpClient.filterStatus((status) => status < 300 || status >= 400),
);

const secretValue = (secret: { secretValue: unknown; secretValueHidden?: boolean } | undefined) => {
  const value = secret?.secretValue;
  const raw = Redacted.isRedacted(value) ? Redacted.value(value) : value;
  return !secret?.secretValueHidden && typeof raw === "string" && raw.length > 0
    ? Effect.succeed(raw)
    : Effect.fail("Secret unavailable" as const);
};

export const infisicalSecret = Effect.fn("Storage.infisicalSecret")(function* (
  token: Redacted.Redacted<string>,
  stage: Stage,
  path: "/executor-files" | "/plana-parents" | "/executor-bots",
  name: string,
  create?: string,
) {
  const params = {
    projectId,
    environment: stage,
    secretPath: path,
    secretName: name,
    type: "shared" as const,
  };
  const credentials = infisical.fromApiKey({
    apiKey: token,
    apiBaseUrl: "https://eu.infisical.com",
  });
  if (create !== undefined) {
    const result = yield* infisical
      .createSecretV4({
        ...params,
        secretValue: Redacted.make(create),
        skipMultilineEncoding: true,
      })
      .pipe(
        infisical.Retry.none,
        noRedirects,
        Effect.provide(credentials),
        storageFailure("Infisical secret creation"),
      );
    if (result && typeof result === "object" && "approval" in result)
      return yield* Effect.fail("Secret approval pending");
    const saved = yield* secretValue(result?.secret);
    if (saved !== create) return yield* Effect.fail("Secret unavailable");
    return saved;
  }
  const result = yield* infisical
    .getSecretByNameV4({
      ...params,
      viewSecretValue: true,
      expandSecretReferences: false,
      includeImports: false,
    })
    .pipe(
      infisical.Retry.none,
      noRedirects,
      Effect.provide(credentials),
      Effect.map((response) => response?.secret ?? undefined),
      Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      storageFailure("Infisical secret lookup"),
    );
  if (result === null) return null;
  if (result?.secretValueHidden !== false) return yield* Effect.fail("Secret unavailable");
  return yield* secretValue(result);
});

const ensureEuBucket = Effect.fn("Storage.ensureEuBucket")(function* (
  config: StorageConfig,
  bucketName: string,
) {
  const request = { accountId: config.accountId, bucketName, jurisdiction: "eu" } as const;
  const observed = yield* r2
    .getBucket(request)
    .pipe(
      Effect.catchTags({ NoSuchBucket: () => Effect.succeed(null) }),
      Retry.none,
      Effect.provide(cloudflare(config)),
      storageFailure("R2 bucket lookup"),
    );
  const bucket =
    observed ??
    (yield* r2
      .createBucket({ accountId: config.accountId, name: bucketName, jurisdiction: "eu" })
      .pipe(
        Effect.catchTags({ BucketAlreadyExists: () => r2.getBucket(request) }),
        Retry.none,
        Effect.provide(cloudflare(config)),
        storageFailure("R2 bucket creation"),
      ));
  if (bucket.name !== bucketName || bucket.jurisdiction !== "eu") {
    return yield* Effect.fail("Bucket jurisdiction mismatch");
  }
});

const inventory = Effect.fn("Storage.inventory")(function* (
  config: Pick<StorageConfig, "accountId" | "cloudflareToken">,
) {
  const tokens = new Map<string, accounts.TokensListResultItem>();
  const pages = yield* accounts.listTokens
    .pages({ accountId: config.accountId, perPage: 1000 })
    .pipe(
      Stream.runCollect,
      Retry.none,
      Effect.provide(cloudflare(config)),
      storageFailure("Cloudflare token listing"),
    );
  for (const page of pages) {
    for (const token of page.result) {
      if (!token.id || !token.name) return yield* Effect.fail("Incomplete token inventory");
      tokens.set(token.id, token);
    }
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
    const policy = token?.policies?.[0];
    const expected =
      role === "reader" ? [READ_PERMISSION_NAME] : [READ_PERMISSION_NAME, WRITE_PERMISSION_NAME];
    const resource = bucketResource(account, storage.bucket);
    if (
      storage.account !== account ||
      token?.status !== "active" ||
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
  const { tokens } = yield* inventory(config);

  const planRole = Effect.fn("Storage.planRole")(function* (role: "reader" | "parent") {
    const name = tokenName(input.stage, id, role);
    const path = role === "reader" ? "/executor-files" : "/plana-parents";
    const matches = tokens.filter((t) => t.name === name);
    const saved = yield* infisicalSecret(config.infisicalToken, input.stage, path, secret);
    // Cloudflare returns the token value only once. Reuse only when Cloudflare
    // and Infisical agree on the exact token; stop on any partial/duplicate state.
    if (matches.length === 1 && saved !== null) {
      const existing = matches[0]!;
      if (
        !existing.id ||
        !matchesSavedSecret(role, saved, {
          account: config.accountId,
          bucket,
          orgId: input.orgId,
          tokenId: existing.id,
        })
      ) {
        return yield* Effect.fail("Ambiguous one-time token");
      }
      return Effect.succeed(existing.id);
    }
    if (matches.length !== 0 || saved !== null) {
      return yield* Effect.fail("Ambiguous one-time token");
    }

    return createRole(role, name, path);
  });

  const createRole = Effect.fn("Storage.createRole")(function* (
    role: "reader" | "parent",
    name: string,
    path: "/executor-files" | "/plana-parents",
  ) {
    const permissionGroups =
      role === "reader"
        ? [{ id: READ_PERMISSION_ID }]
        : [{ id: READ_PERMISSION_ID }, { id: WRITE_PERMISSION_ID }];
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
      .pipe(
        Retry.none,
        Effect.provide(cloudflare(config)),
        storageFailure("Cloudflare token creation"),
      );
    if (!created.id || !created.value) return yield* Effect.fail("Ambiguous one-time token");
    const secretAccessKey = yield* sha256(
      Redacted.isRedacted(created.value) ? Redacted.value(created.value) : created.value,
    );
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

  const reader = yield* planRole("reader");
  const parent = yield* planRole("parent");
  yield* ensureEuBucket(config, bucket);
  const result = yield* decodeStorage({
    bucket,
    account: config.accountId,
    reader: yield* reader,
    parent: yield* parent,
    secret,
  });
  yield* verifyAccess(config, result);
  return result;
});

export const readFileCredential = Effect.fn("Storage.readFileCredential")(function* (
  token: Redacted.Redacted<string>,
  stage: Stage,
  orgId: string,
  storage: Storage,
) {
  const raw = yield* infisicalSecret(token, stage, "/executor-files", storage.secret);
  const parsed = decodeReaderSecret(raw);
  if (
    !raw ||
    parsed._tag === "None" ||
    !matchesSavedSecret("reader", raw, {
      account: storage.account,
      bucket: storage.bucket,
      orgId,
      tokenId: storage.reader,
    })
  )
    return yield* Effect.fail("Wrong company reader");
  return parsed.value;
});
