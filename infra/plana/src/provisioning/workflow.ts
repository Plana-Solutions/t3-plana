import * as Cloudflare from "@alchemy.run/cloudflare";
import { planaOrganizationId } from "@t3tools/shared/telemetryId";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Workflows from "alchemy/Workflows";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Activity, DurableDeferred, Workflow } from "effect/workflow";

import { companyFileId } from "../projectFiles.ts";
import * as OrgPolicyObject from "../orgPolicyObject.ts";
import { reconcileExecutor } from "./executor.ts";
import {
  ConsentChallenge,
  DevAssignment,
  Executor,
  OrgId,
  Progress,
  Stage,
  Storage,
  StorageBlock,
  decodeExecutorConnections,
  executorNextOrigin,
  type Block,
  type ExistingDevConfig,
  type ProvisioningConfig,
  type ReportingSelection,
} from "./model.ts";
import { checkParent } from "./parent.ts";
import { provisionStorage } from "./storage.ts";
import { completeVerification, prepareConsent } from "./verify.ts";

export const PlanaAuthDb = Cloudflare.D1.Database("PlanaAuthDb", {
  jurisdiction: "eu",
  migrations: "./migrations",
}).pipe(RemovalPolicy.retain(Effect.map(Alchemy.Stack, ({ stage }) => stage === "prod")));

const Onboard = Workflow.make("PlanaOnboard", {
  payload: { orgId: OrgId, stage: Stage, generation: Schema.Int },
  idempotencyKey: ({ orgId, stage, generation }) => `${stage}/${orgId}/${generation}`,
});

const consentSubmitted = DurableDeferred.make("consent", { success: Schema.NonEmptyString });

const isStorageBlock = Schema.is(StorageBlock);
const decodeStage = Schema.decodeUnknownEffect(Stage);
const decodeDevAssignment = Schema.decodeOption(Schema.fromJsonString(DevAssignment));
const encodeStorage = Schema.encodeEffect(Schema.fromJsonString(Storage));
const encodeExecutor = Schema.encodeEffect(Schema.fromJsonString(Executor));
const decodeProgress = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Progress.fields,
    storage: Schema.NullOr(Schema.fromJsonString(Storage)),
    executor: Schema.NullOr(Schema.fromJsonString(Executor)),
    execution: Schema.NullOr(Schema.String),
  }),
);

const nonEmptyString = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value) => value.trim().length > 0)),
    Effect.map(Option.map((value) => value.trim())),
  );

const nonEmptyRedacted = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map(Option.filter((value) => Redacted.value(value).trim().length > 0)),
  );

export const provisioningConfigForStage = Effect.fn("Provisioning.config")(function* (
  stage: string,
) {
  const raw =
    stage === "dev"
      ? yield* Config.option(Config.String("PLANA_DEV_ASSIGNMENT"))
      : Option.none<string>();
  const accountId = yield* nonEmptyString("PLANA_PROVISION_CF_ACCOUNT_ID");
  const nextOrg = yield* nonEmptyString("PLANA_NEXT_ORG");
  const nextDevelopers = yield* nonEmptyString("PLANA_NEXT_DEVELOPERS");
  const propertyBase = yield* nonEmptyString("PLANA_PROPERTY_BASE");
  const propertyCommit = yield* nonEmptyString("PLANA_PROPERTY_COMMIT");
  if (
    Option.isNone(accountId) ||
    Option.isNone(nextOrg) ||
    Option.isNone(nextDevelopers) ||
    Option.isNone(propertyBase) ||
    Option.isNone(propertyCommit)
  ) {
    if (Option.isSome(raw))
      return yield* Effect.die(
        "Missing account, Executor or template configuration for PLANA_DEV_ASSIGNMENT",
      );
    return null;
  }
  const shared = {
    accountId: accountId.value,
    nextOrg: nextOrg.value,
    nextDevelopers: nextDevelopers.value,
    propertyBase: propertyBase.value,
    propertyCommit: propertyCommit.value,
  };
  if (Option.isSome(raw)) {
    const assignment = decodeDevAssignment(raw.value);
    const internal = yield* nonEmptyString("PLANA_INTERNAL_ORG_ID");
    const reader = yield* nonEmptyRedacted("PLANA_DEV_FILE_READER");
    const inventory = yield* nonEmptyRedacted("PLANA_DEV_TOKEN_READER");
    const parent = yield* nonEmptyRedacted("PLANA_PARENT_READER");
    if (
      Option.isNone(assignment) ||
      Option.isNone(internal) ||
      assignment.value.orgId !== internal.value ||
      assignment.value.assessment.app !== assignment.value.executor.app ||
      assignment.value.assessment.deployment !== assignment.value.executor.deployment ||
      Option.isNone(parent) ||
      Option.isNone(reader) ||
      Option.isNone(inventory)
    )
      return yield* Effect.die(
        "Invalid PLANA_DEV_ASSIGNMENT, internal organization, assessment or reader configuration",
      );
    return {
      ...shared,
      assignment: assignment.value,
      nextOrigin: executorNextOrigin,
      cloudflareToken: inventory.value,
      infisicalToken: reader.value,
    } satisfies ExistingDevConfig;
  }
  const cloudflareToken = yield* nonEmptyRedacted("PLANA_PROVISION_CF_TOKEN");
  const infisicalToken = yield* nonEmptyRedacted("PLANA_PROVISION_INFISICAL_TOKEN");
  const nextMaintainer = yield* nonEmptyString("PLANA_NEXT_MAINTAINER");
  const nextPassword = yield* nonEmptyRedacted("PLANA_NEXT_PASSWORD");
  const nextOrigin = Option.getOrElse(
    yield* nonEmptyString("PLANA_NEXT_ORIGIN"),
    () => executorNextOrigin,
  );
  if (
    Option.isNone(cloudflareToken) ||
    Option.isNone(infisicalToken) ||
    Option.isNone(nextMaintainer) ||
    Option.isNone(nextPassword)
  ) {
    return null;
  }
  return {
    ...shared,
    cloudflareToken: cloudflareToken.value,
    infisicalToken: infisicalToken.value,
    nextOrigin,
    nextMaintainer: nextMaintainer.value,
    nextPassword: nextPassword.value,
  } satisfies ProvisioningConfig;
});

export const loadProvisioningConfig = Effect.gen(function* () {
  return yield* provisioningConfigForStage((yield* Alchemy.Stack).stage);
});

const loadLegacyConnectionIds = Effect.gen(function* () {
  const raw = yield* nonEmptyString("PLANA_EXECUTOR_CONNECTIONS");
  if (Option.isNone(raw)) return new Set<string>();
  const decoded = decodeExecutorConnections(raw.value);
  return Exit.isSuccess(decoded) ? new Set(Object.values(decoded.value)) : new Set<string>();
});

const provideOutboundHttp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

const noRetries = Cloudflare.Workflows.withStepConfig({
  retries: { limit: 0, delay: "1 second" },
});

const read = Effect.fn("Provisioning.read")(function* (
  db: Cloudflare.D1.QueryDatabaseClient,
  orgId: string,
) {
  const row = yield* db
    .prepare(
      "SELECT step, generation, blocked, verified_at AS verifiedAt, storage, executor, consent_url AS consentUrl, reporting_id AS reportingId, outcome_profile AS outcomeProfile, execution FROM plana_provisioning WHERE org_id = ?",
    )
    .bind(orgId)
    .first();
  return row ? yield* decodeProgress(row).pipe(Effect.orDie) : null;
});

const setBlocked = (
  db: Cloudflare.D1.QueryDatabaseClient,
  orgId: string,
  generation: number,
  reason: Block,
) =>
  db
    .prepare(
      "UPDATE plana_provisioning SET blocked=?, consent_url=NULL, lease=NULL, claimed_at=NULL WHERE org_id=? AND generation=?",
    )
    .bind(reason, orgId, generation)
    .run()
    .pipe(Effect.as(false));

const implementation = Workflows.layer(
  Onboard,
  Effect.gen(function* () {
    const db = yield* Cloudflare.D1.QueryDatabase(yield* PlanaAuthDb);
    const objects = yield* OrgPolicyObject.OrgPolicyObject;
    const config = yield* loadProvisioningConfig;
    const parentToken = Option.getOrUndefined(yield* nonEmptyRedacted("PLANA_PARENT_READER"));
    const legacyIds = yield* loadLegacyConnectionIds;

    return Effect.fn("Provisioning.onboard")(function* ({ orgId, stage, generation }, execution) {
      if (
        !config ||
        !parentToken ||
        ("assignment" in config && (stage !== "dev" || orgId !== config.assignment.orgId))
      ) {
        yield* Activity.make({
          name: "reject-unconfigured",
          success: Schema.Boolean,
          execute: setBlocked(db, orgId, generation, "conflict"),
        }).pipe(noRetries);
        return;
      }

      const storageReady = yield* Activity.make({
        name: "provision-storage",
        success: Schema.Boolean,
        execute: Effect.gen(function* () {
          const row = yield* read(db, orgId);
          if (!row || row.generation !== generation || row.step === "ready" || row.blocked)
            return false;
          if (row.storage) return true;
          yield* db
            .prepare(
              "UPDATE plana_provisioning SET step='storage', execution=?, consent_url=NULL, lease=NULL, claimed_at=NULL WHERE org_id=? AND generation=? AND blocked IS NULL",
            )
            .bind(execution, orgId, generation)
            .run();
          const id = yield* companyFileId(orgId);
          const outcome = yield* provideOutboundHttp(
            "assignment" in config
              ? Effect.succeed(config.assignment.storage)
              : provisionStorage(config, { orgId, stage }),
          ).pipe(
            Effect.map((storage) => ({ ok: true as const, storage })),
            Effect.catchCause((cause) => {
              const first = cause.reasons[0];
              const reason =
                first?._tag === "Fail" && isStorageBlock(first.error)
                  ? first.error
                  : ("storage" as const);
              return Effect.succeed({ ok: false as const, reason });
            }),
          );
          if (!outcome.ok) return yield* setBlocked(db, orgId, generation, outcome.reason);
          const { storage } = outcome;
          if (
            storage.bucket !== `plana-files-${stage}-${id}` ||
            storage.secret !== `R2_${id.toUpperCase()}` ||
            storage.reader === storage.parent
          ) {
            return yield* setBlocked(db, orgId, generation, "conflict");
          }
          const updated = yield* db
            .prepare(
              "UPDATE OR IGNORE plana_provisioning SET storage=?, bucket=? WHERE org_id=? AND generation=?",
            )
            .bind(
              yield* encodeStorage(storage).pipe(Effect.orDie),
              storage.bucket,
              orgId,
              generation,
            )
            .run();
          if (!updated.meta.changes) return yield* setBlocked(db, orgId, generation, "conflict");
          return true;
        }),
      }).pipe(noRetries);
      if (!storageReady) return;

      const executorReady = yield* Activity.make({
        name: "provision-executor",
        success: Schema.Boolean,
        execute: Effect.gen(function* () {
          const row = yield* read(db, orgId);
          if (
            !row ||
            row.generation !== generation ||
            !row.storage ||
            row.step === "ready" ||
            row.blocked
          )
            return false;
          if (row.executor) return true;
          yield* db
            .prepare(
              "UPDATE plana_provisioning SET step='executor', execution=?, consent_url=NULL, lease=NULL, claimed_at=NULL WHERE org_id=? AND generation=? AND blocked IS NULL",
            )
            .bind(execution, orgId, generation)
            .run();
          const id = yield* companyFileId(orgId);
          const displayName = yield* db
            .prepare("SELECT name FROM organization WHERE id=?")
            .bind(orgId)
            .first<string>("name");
          if (!displayName) return yield* setBlocked(db, orgId, generation, "directory");
          const outcome = yield* provideOutboundHttp(
            reconcileExecutor(config, {
              orgId,
              stage,
              storage: row.storage,
              outcomeProfile: row.reportingId ? row.outcomeProfile : null,
              executor: null,
              displayName,
            }),
          ).pipe(
            Effect.map((executor) => ({ ok: true as const, executor })),
            Effect.catch((reason) => Effect.succeed({ ok: false as const, reason })),
          );
          if (!outcome.ok) return yield* setBlocked(db, orgId, generation, outcome.reason);
          const { executor } = outcome;
          if (
            legacyIds.has(executor.connection) ||
            executor.connection !== `plana-${stage}-${id}` ||
            executor.app === executor.source
          ) {
            return yield* setBlocked(db, orgId, generation, "conflict");
          }
          const updated = yield* db
            .prepare(
              `UPDATE OR IGNORE plana_provisioning
               SET executor=?, connection_id=?, app_id=?, bot_id=?, group_id=?,
                   step='verify', blocked=NULL, consent_url=NULL, lease=NULL, claimed_at=NULL
               WHERE org_id=? AND generation=?`,
            )
            .bind(
              yield* encodeExecutor(executor).pipe(Effect.orDie),
              executor.connection,
              executor.app,
              executor.bot,
              executor.group,
              orgId,
              generation,
            )
            .run();
          if (!updated.meta.changes) return yield* setBlocked(db, orgId, generation, "conflict");
          return true;
        }),
      }).pipe(noRetries);
      if (!executorReady) return;

      const challenge = yield* Activity.make({
        name: "prepare-consent",
        success: Schema.NullOr(ConsentChallenge),
        execute: Effect.gen(function* () {
          const row = yield* read(db, orgId);
          if (
            !row ||
            row.generation !== generation ||
            !row.storage ||
            !row.executor ||
            row.step === "ready" ||
            row.blocked
          )
            return null;
          yield* db
            .prepare(
              "UPDATE plana_provisioning SET step='verify', execution=?, consent_url=NULL, lease=NULL, claimed_at=NULL WHERE org_id=? AND generation=? AND blocked IS NULL",
            )
            .bind(execution, orgId, generation)
            .run();
          const outcome = yield* provideOutboundHttp(
            prepareConsent(config, {
              orgId,
              stage,
              storage: row.storage,
              outcomeProfile: row.reportingId ? row.outcomeProfile : null,
              executor: row.executor,
            }),
          ).pipe(
            Effect.map((prepared) => ({ ok: true as const, prepared })),
            Effect.catch((reason) => Effect.succeed({ ok: false as const, reason })),
          );
          if (!outcome.ok) {
            yield* setBlocked(db, orgId, generation, outcome.reason);
            return null;
          }
          yield* db
            .prepare(
              "UPDATE plana_provisioning SET blocked='consent', consent_url=? WHERE org_id=? AND generation=?",
            )
            .bind(outcome.prepared.authorizeUrl, orgId, generation)
            .run();
          return outcome.prepared;
        }),
      }).pipe(noRetries);
      if (!challenge) return;

      const callbackUrl = yield* DurableDeferred.await(consentSubmitted);

      yield* Activity.make({
        name: "complete-verify",
        success: Schema.Boolean,
        execute: Effect.gen(function* () {
          const row = yield* read(db, orgId);
          if (
            !row ||
            row.generation !== generation ||
            row.step !== "verify" ||
            !row.storage ||
            !row.executor
          )
            return false;
          // A rejected callback also sets the consent block, but has no pending URL.
          if (row.blocked !== null) {
            const claimed = yield* db
              .prepare(
                "UPDATE plana_provisioning SET blocked=NULL, consent_url=NULL WHERE org_id=? AND generation=? AND step='verify' AND blocked='consent' AND consent_url IS NOT NULL",
              )
              .bind(orgId, generation)
              .run();
            if (claimed.meta.changes !== 1) return false;
          }
          const app = row.executor.app;
          const bindKey = (key: string) =>
            db
              .prepare(
                `UPDATE plana_provisioning SET executor=json_set(executor,'$.fileKey',?)
             WHERE org_id=? AND generation=? AND app_id=? AND step='verify' AND blocked IS NULL
             AND (json_extract(executor,'$.fileKey') IS NULL OR json_extract(executor,'$.fileKey')=?)
             AND NOT EXISTS (SELECT 1 FROM plana_provisioning WHERE org_id<>? AND json_extract(executor,'$.fileKey')=?)`,
              )
              .bind(key, orgId, generation, app, key, orgId, key)
              .run()
              .pipe(Effect.map((result) => result.meta.changes === 1));
          const verified = yield* provideOutboundHttp(
            completeVerification(
              { orgId, storage: row.storage, app, bindKey, reporting: row.reportingId !== null },
              challenge,
              callbackUrl,
            ),
          ).pipe(
            Effect.map((grant) => ({ ok: true as const, grant })),
            Effect.catch((reason) => Effect.succeed({ ok: false as const, reason })),
          );
          if (!verified.ok) return yield* setBlocked(db, orgId, generation, verified.reason);
          if (
            legacyIds.has(row.executor.connection) ||
            !(yield* checkParent({ orgId, stage, storage: row.storage }, parentToken))
          ) {
            return yield* setBlocked(db, orgId, generation, "storage");
          }
          const now = yield* Clock.currentTimeMillis;
          const verifiedAt = yield* db
            .prepare(
              "UPDATE plana_provisioning SET verified_at=coalesce(verified_at,?) WHERE org_id=? AND generation=? RETURNING verified_at",
            )
            .bind(now, orgId, generation)
            .first<number>("verified_at");
          if (verifiedAt === null) return false;
          const current = yield* read(db, orgId);
          if (
            !current ||
            current.generation !== generation ||
            current.executor?.app !== app ||
            current.blocked
          )
            return false;
          const activated = yield* objects
            .jurisdiction("eu")
            .getByName(orgId)
            .activate(
              {
                orgId,
                stage,
                version: generation,
                storage: row.storage,
                ...(current.reportingId && { reportingId: current.reportingId }),
                executor: current.executor,
                verifiedAt,
              },
              verified.grant,
            );
          if (!activated) return yield* setBlocked(db, orgId, generation, "conflict");
          yield* db
            .prepare(
              "UPDATE plana_provisioning SET step='ready', blocked=NULL, consent_url=NULL, lease=NULL, claimed_at=NULL WHERE org_id=? AND generation=?",
            )
            .bind(orgId, generation)
            .run();
          return true;
        }),
      }).pipe(noRetries);
    });
  }),
).pipe(Layer.provideMerge(Cloudflare.Workflows.layerNativeEngine({ jurisdiction: "eu" })));

export const layer = implementation.pipe(
  Layer.provideMerge(OrgPolicyObject.layerObject),
  Layer.provideMerge(Cloudflare.D1.QueryDatabaseBinding),
);

const isValidConsentCallback = (raw: string) => {
  const url = URL.parse(raw.trim());
  return (
    !!url &&
    url.origin + url.pathname === "http://127.0.0.1:49217/callback" &&
    (url.searchParams.has("code") || url.searchParams.has("error"))
  );
};

export const make = Effect.fn("Provisioning.make")(function* (
  stage: string,
  config: ProvisioningConfig | ExistingDevConfig | null,
  legacy: Readonly<Record<string, string>> | undefined,
  parentToken: Redacted.Redacted<string> | undefined,
  legacyBuckets: ReadonlySet<string>,
) {
  const db = yield* Cloudflare.D1.QueryDatabase(yield* PlanaAuthDb);
  const client = yield* Workflows.RunWorkflow(Onboard);
  const context: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
  const legacyIds = new Set(Object.values(legacy ?? {}));

  const command = Effect.fn("Provisioning.command")(
    function* (
      orgId: string,
      action: "start" | "resume" | "verify" | "consent" | "status",
      consentCallback?: string,
      selection: ReportingSelection = {},
    ) {
      const current = yield* read(db, orgId);
      if (action !== "status") {
        const environment = yield* decodeStage(stage).pipe(Effect.orDie);
        if (
          !config ||
          ("assignment" in config && (stage !== "dev" || orgId !== config.assignment.orgId)) ||
          !parentToken ||
          legacyBuckets.has(orgId) ||
          (legacy && Object.hasOwn(legacy, orgId))
        )
          return null;

        if (action === "consent") {
          if (
            !current ||
            current.step !== "verify" ||
            current.blocked !== "consent" ||
            !current.consentUrl ||
            !current.execution ||
            !consentCallback ||
            !isValidConsentCallback(consentCallback)
          ) {
            return null;
          }
          yield* client.get(current.execution).signal(consentSubmitted, consentCallback.trim());
        } else if (action === "start" && !current) {
          if (
            "assignment" in config &&
            (selection.outcomeProfile ?? "standard") !== config.assignment.assessment.profile
          )
            return null;
          yield* db
            .prepare(
              "INSERT OR IGNORE INTO plana_provisioning(org_id,reporting_id,outcome_profile) VALUES (?,?,?)",
            )
            .bind(
              orgId,
              selection.reportingId ?? planaOrganizationId(orgId),
              selection.outcomeProfile ?? "standard",
            )
            .run();
        } else if (current && (action === "resume" || action === "verify")) {
          let failed = false;
          if (action === "resume" && current.step !== "ready" && !current.blocked) {
            // The first activity may have failed before it could record the execution in D1.
            const id =
              current.execution ??
              (yield* Onboard.executionId({
                orgId,
                stage: environment,
                generation: current.generation,
              }));
            const status = yield* client.get(id).status;
            failed =
              status._tag === "Died" || status._tag === "Failed" || status._tag === "Interrupted";
          }
          if (
            action === "verify"
              ? current.step === "ready"
              : current.step !== "ready" && (current.blocked || failed)
          ) {
            yield* db
              .prepare(
                `UPDATE plana_provisioning
                 SET generation=generation+1, step='starting', blocked=NULL,
                     consent_url=NULL, execution=NULL, lease=NULL, claimed_at=NULL, verified_at=NULL
                 WHERE org_id=? AND generation=? AND step=? AND blocked IS ?`,
              )
              .bind(orgId, current.generation, current.step, current.blocked)
              .run();
          }
        }

        if (action !== "consent") {
          const pending = yield* read(db, orgId);
          if (
            action === "start" &&
            ((selection.reportingId && pending?.reportingId !== selection.reportingId) ||
              (selection.outcomeProfile && pending?.outcomeProfile !== selection.outcomeProfile))
          )
            return null;
          if (pending?.step === "starting") {
            yield* client.start({ orgId, stage: environment, generation: pending.generation });
          }
        }
      }

      const row = action === "status" ? current : yield* read(db, orgId);
      if (!row) return null;
      const { storage, executor } = row;
      const progress = Progress.make({
        step: row.step,
        generation: row.generation,
        blocked: row.blocked,
        verifiedAt: row.verifiedAt,
        storage,
        executor,
        consentUrl: row.consentUrl,
        reportingId: row.reportingId,
        outcomeProfile: row.outcomeProfile,
      });
      if (
        row.step === "ready" &&
        (!parentToken || !storage || !executor || legacyIds.has(executor.connection))
      ) {
        return {
          ...progress,
          blocked: "conflict" as const,
          verifiedAt: null,
          consentUrl: null,
        };
      }
      return progress;
    },
    Effect.provideService(Alchemy.RuntimeContext, context),
  );

  const legacyAvailable = Effect.fn("Provisioning.legacyAvailable")(
    function* (connection: string) {
      return !(yield* db
        .prepare("SELECT org_id FROM plana_provisioning WHERE connection_id=?")
        .bind(connection)
        .first());
    },
    Effect.provideService(Alchemy.RuntimeContext, context),
  );

  return { command, legacyAvailable };
});
