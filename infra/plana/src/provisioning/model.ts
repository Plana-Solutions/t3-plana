import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const decodeExecutorConnections = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NonEmptyString)),
);

export const executorNextOrigin = "https://executor-next.planasolutions.ai";
export const projectId = "44700023-a45c-40a7-9f95-2ca69713cce2";
export const Stage = Schema.Literals(["dev", "staging", "prod"]);
export type Stage = typeof Stage.Type;
export const OrgId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));
export const OutcomeProfile = Schema.Literals(["standard", "property"]);
export type OutcomeProfile = typeof OutcomeProfile.Type;
export const ReportKey = Schema.String.check(Schema.isUUID(4));
export const MunicipalityCode = Schema.String.check(Schema.isPattern(/^[0-9]{4}$/));
export const BaseApp = Schema.Literals(["property", "municipality"]);
export interface ProvisioningSelection {
  readonly municipalityCode?: string;
  readonly reportingId?: string;
  readonly outcomeProfile?: OutcomeProfile;
}
const ReportingId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

// A pre-booked report belongs to one stage and the customer approved at first setup.
// Keep the original assignment across slug changes, re-verification and retries.
export const reportingIdFor = (stage: string, slug: string, key: string) =>
  hashTelemetryId(JSON.stringify(["plana:report", stage, slug, key.toLowerCase()]));

const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,100}$/));

export const Revision = Schema.Struct({ source: Id, commit: Id });
export const Template = Schema.Union([
  Schema.Struct({ ...Revision.fields, kind: Schema.Literal("property") }),
  Schema.Struct({
    ...Revision.fields,
    kind: Schema.Literal("municipality"),
    municipalityCode: MunicipalityCode,
  }),
]);
export type Template = typeof Template.Type;
export function selectTemplate(
  config: Pick<ProvisioningConfig, "property" | "municipality">,
  municipalityCode?: string,
): Template | null {
  if (municipalityCode === undefined) return { kind: "property", ...config.property };
  if (!config.municipality || config.municipality.source === config.property.source) return null;
  return { kind: "municipality", ...config.municipality, municipalityCode };
}

export const ParentSecret = Schema.fromJsonString(
  Schema.Struct({
    orgId: Schema.NonEmptyString,
    endpoint: Schema.NonEmptyString,
    bucketName: Schema.NonEmptyString,
    region: Schema.Literal("auto"),
    accessKeyId: Schema.NonEmptyString,
    secretAccessKey: Schema.NonEmptyString,
  }),
);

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

export const signedAppFields = { app: Executor.fields.app, timestamp: Schema.Int };

export const Runtime = Schema.Struct({
  orgId: OrgId,
  stage: Stage,
  version: Schema.Int,
  reportingId: Schema.optionalKey(ReportingId),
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

export const VerificationBlock = Schema.Literals([
  "Missing app-only assessment tool",
  "Missing call tool",
  "File identity unavailable",
  "File identity mismatch",
  "File grant unavailable",
  "Unexpected file reader",
  "Case list unavailable",
  "File list unavailable",
  "Unexpected scope",
  "Unchanged access grant",
]);
export const Block = Schema.Literals([
  ...VerificationBlock.literals,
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
  template: Schema.optionalKey(Schema.NullOr(Template)),
  step: Schema.Literals(["starting", "storage", "executor", "verify", "ready"]),
  generation: Schema.Int,
  blocked: Schema.NullOr(Block),
  reportingId: Schema.NullOr(ReportingId),
  outcomeProfile: OutcomeProfile,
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
  readonly property: { readonly source: string; readonly commit: string };
  readonly municipality: { readonly source: string; readonly commit: string } | null;
}
