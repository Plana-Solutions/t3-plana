import * as Cloudflare from "@alchemy.run/cloudflare";
import { planaOrganizationId } from "@t3tools/shared/telemetryId";
import * as Alchemy from "alchemy";
import * as Workflows from "alchemy/Workflows";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Activity, DurableDeferred, Workflow } from "effect/workflow";

import {
  optionalNonEmptyRedacted,
  optionalNonEmptyString,
} from "@t3tools/shared/planaOptionalConfig";
import {
  companyExecutorKey,
  companyFileBucketName,
  companyFileId,
  companyFileSecretName,
} from "../projectFiles.ts";
import * as OrgPolicyObject from "../orgPolicyObject.ts";
import { reconcileExecutor } from "./executor.ts";
import {
  ConsentChallenge,
  Executor,
  OrgId,
  Progress,
  Stage,
  Storage,
  StorageBlock,
  consentRedirect,
  executorNextOrigin,
  type Block,
  type ProvisioningConfig,
  type ReportingSelection,
} from "./model.ts";
import { checkParent, provideOutboundHttp } from "./parent.ts";
import { provisionStorage, verifyAccess } from "./storage.ts";
import { completeVerification, prepareConsent } from "./verify.ts";

export const PlanaAuthDb = Cloudflare.D1.Database("PlanaAuthDb", {
  jurisdiction: "eu",
  migrations: "./migrations",
});

const Onboard = Workflow.make("PlanaOnboard", {
  payload: { orgId: OrgId, stage: Stage, generation: Schema.Int },
  idempotencyKey: ({ orgId, stage, generation }) => `${stage}/${orgId}/${generation}`,
});

const consentSubmitted = DurableDeferred.make("consent", { success: Schema.NonEmptyString });

const isStorageBlock = Schema.is(StorageBlock);
const decodeStage = Schema.decodeUnknownEffect(Stage);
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

export const loadProvisioningConfig = Effect.gen(function* () {
  const fields = {
    accountId: yield* optionalNonEmptyString("PLANA_PROVISION_CF_ACCOUNT_ID"),
    cloudflareToken: yield* optionalNonEmptyRedacted("PLANA_PROVISION_CF_TOKEN"),
    infisicalToken: yield* optionalNonEmptyRedacted("PLANA_PROVISION_INFISICAL_TOKEN"),
    nextOrg: yield* optionalNonEmptyString("PLANA_NEXT_ORG"),
    nextDevelopers: yield* optionalNonEmptyString("PLANA_NEXT_DEVELOPERS"),
    nextMaintainer: yield* optionalNonEmptyString("PLANA_NEXT_MAINTAINER"),
    nextPassword: yield* optionalNonEmptyRedacted("PLANA_NEXT_PASSWORD"),
    propertyBase: yield* optionalNonEmptyString("PLANA_PROPERTY_BASE"),
    propertyCommit: yield* optionalNonEmptyString("PLANA_PROPERTY_COMMIT"),
  };
  const nextOrigin = Option.getOrElse(
    yield* optionalNonEmptyString("PLANA_NEXT_ORIGIN"),
    () => executorNextOrigin,
  );
  return Option.getOrNull(
    Option.map(Option.all(fields), (config): ProvisioningConfig => ({ ...config, nextOrigin })),
  );
});

const legacyConnections = Config.schema(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.NonEmptyString.check(Schema.isTrimmed())),
  ),
  "PLANA_EXECUTOR_CONNECTIONS",
).pipe(Config.withDefault({}));

export const loadExecutorConnections = Effect.gen(function* () {
  const connections = yield* legacyConnections.pipe(
    Effect.catch(() => Effect.die("Invalid PLANA_EXECUTOR_CONNECTIONS")),
  );
  const byOrg = new Map(Object.entries(connections));
  const ids = new Set(byOrg.values());
  if (ids.size !== byOrg.size) return yield* Effect.die("Duplicate Executor connection");
  return { byOrg, ids };
});

export const loadParentReader = optionalNonEmptyRedacted("PLANA_PARENT_READER");

const noRetries = Cloudflare.Workflows.withStepConfig({
  retries: { limit: 0, delay: "1 second" },
});

const progressColumns =
  "step, generation, blocked, verified_at AS verifiedAt, storage, executor, consent_url AS consentUrl, reporting_id AS reportingId, outcome_profile AS outcomeProfile, execution";

const read = Effect.fn("Provisioning.read")(function* (
  db: Cloudflare.D1.QueryDatabaseClient,
  orgId: string,
) {
  const row = yield* db
    .prepare(`SELECT ${progressColumns} FROM plana_provisioning WHERE org_id = ?`)
    .bind(orgId)
    .first();
  return row ? yield* decodeProgress(row).pipe(Effect.orDie) : null;
});

const implementation = Workflows.layer(
  Onboard,
  Effect.gen(function* () {
    const db = yield* Cloudflare.D1.QueryDatabase(yield* PlanaAuthDb);
    const objects = OrgPolicyObject.euOrgObjects(yield* OrgPolicyObject.OrgPolicyObject);
    const config = yield* loadProvisioningConfig;
    const parentToken = Option.getOrUndefined(yield* loadParentReader);
    const { ids: legacyIds } = yield* loadExecutorConnections;

    return Effect.fn("Provisioning.onboard")(function* ({ orgId, stage, generation }) {
      // Claim and read the same generation. A rejected callback has a consent block but no URL.
      const enter = Effect.fn("Provisioning.enter")(function* (
        step: "storage" | "executor" | "verify",
      ) {
        const eligible =
          step === "verify"
            ? "step='verify' AND (blocked IS NULL OR (blocked='consent' AND consent_url IS NOT NULL))"
            : "step <> 'ready' AND blocked IS NULL";
        const row = yield* db
          .prepare(
            `UPDATE plana_provisioning SET step=?, blocked=NULL, consent_url=NULL
           WHERE org_id=? AND generation=? AND ${eligible} RETURNING ${progressColumns}`,
          )
          .bind(step, orgId, generation)
          .first();
        return row ? yield* decodeProgress(row).pipe(Effect.orDie) : null;
      });
      const setBlocked = (reason: Block) =>
        db
          .prepare(
            "UPDATE plana_provisioning SET blocked=?, consent_url=NULL WHERE org_id=? AND generation=? AND step <> 'ready'",
          )
          .bind(reason, orgId, generation)
          .run()
          .pipe(Effect.as(false));

      if (!config || !parentToken) {
        yield* Activity.make({
          name: "reject-unconfigured",
          success: Schema.Boolean,
          execute: setBlocked("conflict"),
        }).pipe(noRetries);
        return;
      }

      const storageReady = yield* Activity.make({
        name: "provision-storage",
        success: Schema.Boolean,
        execute: Effect.gen(function* () {
          const row = yield* enter("storage");
          if (!row) return false;
          if (row.storage) {
            return yield* provideOutboundHttp(verifyAccess(config, row.storage)).pipe(
              Effect.as(true),
              Effect.catchCause(() => setBlocked("storage")),
            );
          }
          const id = yield* companyFileId(orgId);
          const outcome = yield* provideOutboundHttp(
            provisionStorage(config, { orgId, stage }),
          ).pipe(Effect.exit);
          if (Exit.isFailure(outcome)) {
            const first = outcome.cause.reasons[0];
            return yield* setBlocked(
              first?._tag === "Fail" && isStorageBlock(first.error) ? first.error : "storage",
            );
          }
          const storage = outcome.value;
          if (
            storage.bucket !== companyFileBucketName(stage, id) ||
            storage.secret !== companyFileSecretName(id) ||
            storage.reader === storage.parent
          ) {
            return yield* setBlocked("conflict");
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
          if (!updated.meta.changes) return yield* setBlocked("conflict");
          return true;
        }),
      }).pipe(noRetries);
      if (!storageReady) return;

      const challenge = yield* Activity.make({
        name: "prepare-consent",
        success: Schema.NullOr(ConsentChallenge),
        execute: Effect.gen(function* () {
          const row = yield* enter("executor");
          if (!row?.storage) return null;
          const displayName = row.executor
            ? null
            : yield* db
                .prepare("SELECT name FROM organization WHERE id=?")
                .bind(orgId)
                .first<string>("name");
          if (!row.executor && !displayName) return yield* Effect.fail("directory" as const);
          const executor = yield* reconcileExecutor(config, {
            orgId,
            stage,
            storage: row.storage,
            outcomeProfile: row.reportingId ? row.outcomeProfile : null,
            executor: row.executor,
            ...(displayName && { displayName }),
          });
          if (
            legacyIds.has(executor.connection) ||
            executor.connection !== companyExecutorKey(stage, yield* companyFileId(orgId)) ||
            executor.app === executor.source
          )
            return yield* Effect.fail("conflict" as const);
          // Keep the original assignment (including its bound file key) on every re-verification.
          if (!row.executor) {
            const updated = yield* db
              .prepare(
                `UPDATE OR IGNORE plana_provisioning
                 SET executor=?, connection_id=?, app_id=?, bot_id=?, group_id=?, step='verify'
                 WHERE org_id=? AND generation=? AND blocked IS NULL AND executor IS NULL`,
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
            if (!updated.meta.changes) return yield* Effect.fail("conflict" as const);
          }
          const challenge = yield* prepareConsent(config.nextOrigin, executor);
          const pending = yield* db
            .prepare(
              "UPDATE plana_provisioning SET step='verify', blocked='consent', consent_url=? WHERE org_id=? AND generation=? AND blocked IS NULL AND app_id=?",
            )
            .bind(challenge.authorizeUrl, orgId, generation, executor.app)
            .run();
          return pending.meta.changes ? challenge : null;
        }).pipe(
          provideOutboundHttp,
          Effect.catch((reason) => setBlocked(reason).pipe(Effect.as(null))),
        ),
      }).pipe(noRetries);
      if (!challenge) return;

      const callbackUrl = yield* DurableDeferred.await(consentSubmitted);

      yield* Activity.make({
        name: "complete-verify",
        success: Schema.Boolean,
        execute: Effect.gen(function* () {
          const row = yield* enter("verify");
          if (!row?.storage || !row.executor) return false;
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
          ).pipe(Effect.result);
          if (verified._tag === "Failure") return yield* setBlocked(verified.failure);
          if (
            legacyIds.has(row.executor.connection) ||
            !(yield* checkParent({ orgId, stage, storage: row.storage }, parentToken))
          ) {
            return yield* setBlocked("storage");
          }
          const now = yield* Clock.currentTimeMillis;
          const updated = yield* db
            .prepare(
              `UPDATE plana_provisioning SET verified_at=coalesce(verified_at,?)
               WHERE org_id=? AND generation=? AND app_id=? AND step='verify' AND blocked IS NULL
               RETURNING ${progressColumns}`,
            )
            .bind(now, orgId, generation, app)
            .first();
          if (!updated) return false;
          const current = yield* decodeProgress(updated).pipe(Effect.orDie);
          if (current.executor?.app !== app || current.verifiedAt === null) return false;
          const activated = yield* objects.getByName(orgId).activate(
            {
              orgId,
              stage,
              version: generation,
              storage: row.storage,
              ...(current.reportingId && { reportingId: current.reportingId }),
              executor: current.executor,
              verifiedAt: current.verifiedAt,
            },
            verified.success,
          );
          if (!activated) return yield* setBlocked("conflict");
          yield* db
            .prepare(
              "UPDATE plana_provisioning SET step='ready', blocked=NULL, consent_url=NULL WHERE org_id=? AND generation=?",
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
    url.origin + url.pathname === consentRedirect &&
    (url.searchParams.has("code") || url.searchParams.has("error"))
  );
};

export const make = Effect.fn("Provisioning.make")(function* (
  stage: string,
  enabled: boolean,
  legacy: Effect.Success<typeof loadExecutorConnections>,
  parentToken: Redacted.Redacted<string> | undefined,
  legacyBuckets: ReadonlySet<string>,
) {
  const db = yield* Cloudflare.D1.QueryDatabase(yield* PlanaAuthDb);
  const client = yield* Workflows.RunWorkflow(Onboard);
  const context: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;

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
        if (!enabled || !parentToken || legacyBuckets.has(orgId) || legacy.byOrg.has(orgId))
          return null;

        // A pending run may have been started by an older workflow version.
        const executionId = (row: NonNullable<typeof current>) =>
          row.execution !== null
            ? Effect.succeed(row.execution)
            : Onboard.executionId({ orgId, stage: environment, generation: row.generation });

        if (action === "consent") {
          if (
            !current ||
            current.step !== "verify" ||
            current.blocked !== "consent" ||
            !current.consentUrl ||
            !consentCallback ||
            !isValidConsentCallback(consentCallback)
          ) {
            return null;
          }
          yield* client
            .get(yield* executionId(current))
            .signal(consentSubmitted, consentCallback.trim());
        } else if (action === "start" && !current) {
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
            const status = yield* client.get(yield* executionId(current)).status;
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
                     consent_url=NULL, execution=NULL, verified_at=NULL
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
      const { execution: _, ...fields } = row;
      const progress = Progress.make(fields);
      const { storage, executor } = progress;
      if (
        row.step === "ready" &&
        (!parentToken || !storage || !executor || legacy.ids.has(executor.connection))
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
