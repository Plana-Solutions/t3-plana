import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { executorOrigin } from "../../../executor/src/origin.ts";
import {
  optionalNonEmptyRedacted,
  optionalNonEmptyString,
} from "@t3tools/shared/planaOptionalConfig";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const executorNextOrigin = executorOrigin("prod");

/** The connection-scoped MCP URL; workspace grants are bound to this exact string. */
export const executorMcpResource = (origin: string, connection: string) =>
  origin + "/mcp?connection=" + connection;

export const oauthServer = (origin: string) => ({
  issuer: origin + "/api/auth",
  registration_endpoint: origin + "/api/auth/oauth2/register",
  token_endpoint: origin + "/api/auth/oauth2/token",
  revocation_endpoint: origin + "/api/auth/oauth2/revoke",
});

export const consentRedirect = "http://127.0.0.1:49217/callback";
export const Stage = Schema.Literals(["dev", "staging", "prod"]);
export type Stage = typeof Stage.Type;
export const OrgId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));
export const ProvisioningAction = Schema.Literals([
  "start",
  "status",
  "resume",
  "verify",
  "consent",
]);
export const OutcomeProfile = Schema.Literals(["standard", "property"]);
export type OutcomeProfile = typeof OutcomeProfile.Type;
export const ReportKey = Schema.String.check(Schema.isUUID(4));
export interface ReportingSelection {
  readonly reportingId?: string;
  readonly outcomeProfile?: OutcomeProfile;
}
const ReportingId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

// A pre-booked report belongs to one stage and the customer approved at first setup.
// Keep the original assignment across slug changes, re-verification and retries.
export const reportingIdFor = (stage: string, slug: string, key: string) =>
  hashTelemetryId(JSON.stringify(["plana:report", stage, slug, key.toLowerCase()]));

const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,100}$/));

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
  "Cloudflare token lookup",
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
  reportingId: Schema.NullOr(ReportingId),
  outcomeProfile: OutcomeProfile,
  verifiedAt: Schema.NullOr(Schema.Number),
  storage: Schema.NullOr(Storage),
  executor: Schema.NullOr(Executor),
  consentUrl: Schema.optional(Schema.NullOr(Schema.String)),
});
export type Progress = typeof Progress.Type;

export const loadProvisioningConfig = Config.all({
  accountId: optionalNonEmptyString("PLANA_PROVISION_CF_ACCOUNT_ID"),
  cloudflareToken: optionalNonEmptyRedacted("PLANA_PROVISION_CF_TOKEN"),
  infisicalToken: optionalNonEmptyRedacted("PLANA_PROVISION_INFISICAL_TOKEN"),
  nextOrg: optionalNonEmptyString("PLANA_NEXT_ORG"),
  nextDevelopers: optionalNonEmptyString("PLANA_NEXT_DEVELOPERS"),
  nextMaintainer: optionalNonEmptyString("PLANA_NEXT_MAINTAINER"),
  nextPassword: optionalNonEmptyRedacted("PLANA_NEXT_PASSWORD"),
  propertyBase: optionalNonEmptyString("PLANA_PROPERTY_BASE"),
  propertyCommit: optionalNonEmptyString("PLANA_PROPERTY_COMMIT"),
  nextOrigin: optionalNonEmptyString("PLANA_NEXT_ORIGIN").pipe(
    Config.map(Option.orElseSome(() => executorNextOrigin)),
  ),
}).pipe(Config.map((fields) => Option.getOrNull(Option.all(fields))));

export type ProvisioningConfig = NonNullable<Config.Success<typeof loadProvisioningConfig>>;
