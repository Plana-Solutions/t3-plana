import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const executorNextOrigin = "https://executor-next.planasolutions.ai";
export const projectId = "44700023-a45c-40a7-9f95-2ca69713cce2";
export const Stage = Schema.Literals(["dev", "staging", "prod"]);
export type Stage = typeof Stage.Type;
export const OrgId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));
const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,100}$/));

export const Storage = Schema.Struct({
  bucket: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{3,63}$/)),
  account: Id,
  parent: Id,
  reader: Id,
  secret: Schema.String.check(Schema.isPattern(/^R2_[A-F0-9]{24}$/)),
});
export type Storage = typeof Storage.Type;

export const FileKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{43}$/));
export const Executor = Schema.Struct({
  fileKey: Schema.optionalKey(FileKey),
  group: Id,
  bot: Id,
  app: Id,
  slug: Id,
  source: Id,
  commit: Id,
  deployment: Id,
  connection: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
});
export type Executor = typeof Executor.Type;

export const Runtime = Schema.Struct({
  orgId: OrgId,
  stage: Stage,
  version: Schema.Int,
  storage: Storage,
  executor: Executor,
  verifiedAt: Schema.Int,
});
export type Runtime = typeof Runtime.Type;

export const StorageBlock = Schema.Literals([
  "R2 bucket lookup",
  "R2 bucket creation",
  "Bucket jurisdiction mismatch",
  "Cloudflare token listing",
  "Incomplete token inventory",
  "Cloudflare token creation",
  "Ambiguous one-time token",
  "Token policy mismatch",
  "Infisical secret lookup",
  "Infisical secret creation",
  "Secret approval pending",
  "Secret unavailable",
]);

export const Block = Schema.Literals([
  ...StorageBlock.literals,
  "storage",
  "directory",
  "bot",
  "copy",
  "audience",
  "settings",
  "connection",
  "consent",
  "verification",
  "conflict",
]);
export type Block = typeof Block.Type;

export const ConsentChallenge = Schema.Struct({
  origin: Schema.NonEmptyString,
  resource: Schema.NonEmptyString,
  redirect: Schema.NonEmptyString,
  clientId: Schema.NonEmptyString,
  clientSecret: Schema.NullOr(Schema.NonEmptyString),
  state: Schema.NonEmptyString,
  verifier: Schema.NonEmptyString,
  authorizeUrl: Schema.NonEmptyString,
  slug: Id,
});
export type ConsentChallenge = typeof ConsentChallenge.Type;

export const Progress = Schema.Struct({
  step: Schema.Literals(["starting", "storage", "executor", "verify", "ready"]),
  generation: Schema.Int,
  blocked: Schema.NullOr(Block),
  verifiedAt: Schema.NullOr(Schema.Number),
  storage: Schema.NullOr(Storage),
  executor: Schema.NullOr(Executor),
  consentUrl: Schema.optional(Schema.NullOr(Schema.String)),
});
export type Progress = typeof Progress.Type;

export interface ProvisioningConfig {
  readonly accountId: string;
  readonly cloudflareToken: Redacted.Redacted<string>;
  readonly infisicalToken: Redacted.Redacted<string>;
  readonly nextOrigin: string;
  readonly nextOrg: string;
  readonly nextDevelopers: string;
  readonly nextMaintainer: string;
  readonly nextPassword: Redacted.Redacted<string>;
  readonly propertyBase: string;
  readonly propertyCommit: string;
}
