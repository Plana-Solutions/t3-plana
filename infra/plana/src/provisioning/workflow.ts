import * as Cloudflare from "@alchemy.run/cloudflare";
import { planaOrganizationId } from "@t3tools/shared/telemetryId";
import * as Alchemy from "alchemy";
import * as Workflows from "alchemy/Workflows";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Activity, DurableDeferred, Workflow } from "effect/workflow";

import { companyFileId } from "../projectFiles.ts";
import { checkParent } from "./parent.ts";
import { tokensEqual } from "../sandboxBackup.ts";
import * as OrgPolicyObject from "../orgPolicyObject.ts";
import {
  Executor,
  OrgId,
  type ReportingSelection,
  Progress,
  Receipt,
  Stage,
  Step,
  Storage,
  Task,
  type Block,
} from "./model.ts";

export const PlanaAuthDb = Cloudflare.D1.Database("PlanaAuthDb", {
  jurisdiction: "eu",
  migrations: "./migrations",
});

const Onboard = Workflow.make("PlanaOnboard", {
  payload: { orgId: OrgId, stage: Stage, generation: Schema.Int },
  idempotencyKey: ({ orgId, stage, generation }) => `${stage}/${orgId}/${generation}`,
});
const completed = (step: typeof Step.Type) => DurableDeferred.make(step, { success: Receipt });

const decodeStage = Schema.decodeUnknownEffect(Stage);
const encodeStorage = Schema.encodeEffect(Schema.fromJsonString(Storage));
const encodeExecutor = Schema.encodeEffect(Schema.fromJsonString(Executor));
const decodeProgress = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Progress.fields,
    storage: Schema.NullOr(Schema.fromJsonString(Storage)),
    executor: Schema.NullOr(Schema.fromJsonString(Executor)),
    execution: Schema.NullOr(Schema.String),
    claimed_at: Schema.NullOr(Schema.Int),
  }),
);
const read = Effect.fn("Provisioning.read")(function* (
  db: Cloudflare.D1.QueryDatabaseClient,
  orgId: string,
) {
  const row = yield* db
    .prepare(
      "SELECT *, verified_at AS verifiedAt, reporting_id AS reportingId, outcome_profile AS outcomeProfile FROM plana_provisioning WHERE org_id = ?",
    )
    .bind(orgId)
    .first();
  return row ? yield* decodeProgress(row).pipe(Effect.orDie) : null;
});

const implementation = Workflows.layer(
  Onboard,
  Effect.gen(function* () {
    const db = yield* Cloudflare.D1.QueryDatabase(yield* PlanaAuthDb);
    const objects = yield* OrgPolicyObject.OrgPolicyObject;
    return Effect.fn("Provisioning.onboard")(function* ({ orgId, stage, generation }, execution) {
      for (const step of ["storage", "executor", "verify"] as const) {
        const queued = yield* Activity.make({
          name: `request-${step}`,
          success: Schema.Boolean,
          execute: Effect.gen(function* () {
            const row = yield* read(db, orgId);
            if (!row || row.generation !== generation || row.step === "ready" || row.blocked)
              return false;
            if ((step === "storage" && row.storage) || (step === "executor" && row.executor))
              return false;
            if (row.step === step) return row.execution === execution;
            const update = yield* db
              .prepare(`UPDATE plana_provisioning SET step=?, execution=?, lease=NULL, claimed_at=NULL
            WHERE org_id=? AND generation=? AND step=? AND blocked IS NULL`)
              .bind(step, execution, orgId, generation, row.step)
              .run();
            return update.meta.changes === 1;
          }),
        });
        if (!queued) continue;
        const receipt = yield* DurableDeferred.await(completed(step));
        const proceed = yield* Activity.make({
          name: `record-${step}`,
          success: Schema.Boolean,
          execute: Effect.gen(function* () {
            const row = yield* read(db, orgId);
            if (!row || row.generation !== generation || row.step !== step || row.blocked)
              return false;
            const block = (reason: Block) =>
              db
                .prepare(
                  "UPDATE plana_provisioning SET blocked=?,lease=NULL WHERE org_id=? AND generation=?",
                )
                .bind(reason, orgId, generation)
                .run()
                .pipe(Effect.as(false));
            if (receipt.kind === "blocked") return yield* block(receipt.reason);
            if (receipt.kind !== step) return yield* block("conflict");
            if (receipt.kind === "verify") {
              if (!row.executor || !row.storage) return yield* block("conflict");
              const now = yield* Clock.currentTimeMillis;
              const verifiedAt = yield* db
                .prepare(`UPDATE plana_provisioning
              SET verified_at=coalesce(verified_at,?) WHERE org_id=? AND generation=? RETURNING verified_at`)
                .bind(now, orgId, generation)
                .first<number>("verified_at");
              if (verifiedAt === null) return false;
              const activated = yield* objects
                .jurisdiction("eu")
                .getByName(orgId)
                .activate({
                  orgId,
                  stage,
                  version: generation,
                  storage: row.storage,
                  executor: row.executor,
                  verifiedAt,
                  ...(row.reportingId && { reportingId: row.reportingId }),
                });
              if (!activated) return yield* block("conflict");
              yield* db
                .prepare(
                  "UPDATE plana_provisioning SET step='ready',lease=NULL WHERE org_id=? AND generation=?",
                )
                .bind(orgId, generation)
                .run();
              return true;
            }
            const update =
              receipt.kind === "storage"
                ? db
                    .prepare(`UPDATE OR IGNORE plana_provisioning SET storage=?,bucket=?
                WHERE org_id=? AND generation=?`)
                    .bind(
                      yield* encodeStorage(receipt.storage).pipe(Effect.orDie),
                      receipt.storage.bucket,
                      orgId,
                      generation,
                    )
                : db
                    .prepare(`UPDATE OR IGNORE plana_provisioning SET executor=?,connection_id=?,app_id=?,bot_id=?,group_id=?
                WHERE org_id=? AND generation=?`)
                    .bind(
                      yield* encodeExecutor(receipt.executor).pipe(Effect.orDie),
                      receipt.executor.connection,
                      receipt.executor.app,
                      receipt.executor.bot,
                      receipt.executor.group,
                      orgId,
                      generation,
                    );
            if (!(yield* update.run()).meta.changes) return yield* block("conflict");
            return true;
          }),
        });
        if (!proceed) return;
      }
    });
  }),
).pipe(Layer.provideMerge(Cloudflare.Workflows.layerNativeEngine({ jurisdiction: "eu" })));

export const layer = implementation.pipe(
  Layer.provideMerge(OrgPolicyObject.layerObject),
  Layer.provideMerge(Cloudflare.D1.QueryDatabaseBinding),
);

const runnerInput = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ action: Schema.Literal("claim"), stage: Stage }),
    Schema.Struct({
      action: Schema.Literal("complete"),
      stage: Stage,
      orgId: OrgId,
      step: Step,
      lease: Schema.String,
      receipt: Receipt,
    }),
  ]),
);
const decodeTask = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Task.fields,
    storage: Schema.NullOr(Schema.fromJsonString(Storage)),
    executor: Schema.NullOr(Schema.fromJsonString(Executor)),
  }),
);
export const make = Effect.fn("Provisioning.make")(function* (
  stage: string,
  runnerToken: Redacted.Redacted<string> | undefined,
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
      action: "start" | "resume" | "verify" | "status",
      selection: ReportingSelection = {},
    ) {
      const current = yield* read(db, orgId);
      if (action !== "status") {
        const environment = yield* decodeStage(stage).pipe(Effect.orDie);
        if (
          !runnerToken ||
          !parentToken ||
          legacyBuckets.has(orgId) ||
          (legacy && Object.hasOwn(legacy, orgId))
        )
          return null;
        if (action === "start" && !current) {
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
          const expired =
            current.claimed_at !== null &&
            (yield* Clock.currentTimeMillis) - current.claimed_at > 900_000;
          let failed = false;
          if (action === "resume" && current.step !== "ready" && !current.blocked && !expired) {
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
              : current.step !== "ready" && (current.blocked || expired || failed)
          ) {
            yield* db
              .prepare(`UPDATE plana_provisioning SET generation=generation+1,step='starting',
            blocked=NULL, execution=NULL,lease=NULL,claimed_at=NULL,verified_at=NULL
            WHERE org_id=? AND generation=? AND step=? AND claimed_at IS ? AND blocked IS ?`)
              .bind(orgId, current.generation, current.step, current.claimed_at, current.blocked)
              .run();
          }
        }
        const pending = yield* read(db, orgId);
        if (
          action === "start" &&
          ((selection.reportingId && pending?.reportingId !== selection.reportingId) ||
            (selection.outcomeProfile && pending?.outcomeProfile !== selection.outcomeProfile))
        )
          return null;
        if (pending?.step === "starting")
          yield* client.start({ orgId, stage: environment, generation: pending.generation });
      }
      const row = action === "status" ? current : yield* read(db, orgId);
      if (!row) return null;
      const { storage, executor } = row;
      const progress = Progress.make({
        step: row.step,
        generation: row.generation,
        blocked: row.blocked,
        verifiedAt: row.verifiedAt,
        reportingId: row.reportingId,
        outcomeProfile: row.outcomeProfile,
        storage,
        executor,
      });
      if (
        row.step === "ready" &&
        (!parentToken || !storage || !executor || legacyIds.has(executor.connection))
      )
        return { ...progress, blocked: "conflict" as const, verifiedAt: null };
      return progress;
    },
    Effect.provideService(Alchemy.RuntimeContext, context),
  );
  const runner = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (
      !runnerToken ||
      !token ||
      request.method !== "POST" ||
      !(yield* tokensEqual(token, Redacted.value(runnerToken)))
    ) {
      return HttpServerResponse.empty({ status: 404 });
    }
    const parsed = runnerInput(yield* request.json.pipe(Effect.orElseSucceed(() => null)));
    if (Option.isNone(parsed) || parsed.value.stage !== stage)
      return HttpServerResponse.empty({ status: 400 });
    const input = parsed.value;
    if (input.action === "claim") {
      const row = yield* db
        .prepare(`UPDATE plana_provisioning SET lease=?,claimed_at=?
        WHERE org_id=(SELECT org_id FROM plana_provisioning WHERE step IN ('storage','executor','verify')
          AND blocked IS NULL AND lease IS NULL ORDER BY rowid LIMIT 1)
        RETURNING org_id AS orgId,generation,step,lease,storage,executor,reporting_id AS reportingId,outcome_profile AS outcomeProfile`)
        .bind(yield* (yield* SecureRandom.SecureRandom).uuidV4(), yield* Clock.currentTimeMillis)
        .first();
      return HttpServerResponse.jsonUnsafe(
        row ? yield* decodeTask({ ...row, stage }).pipe(Effect.orDie) : null,
      );
    }
    const { orgId, lease, step, receipt } = input;
    const execution = yield* db
      .prepare(
        "SELECT execution FROM plana_provisioning WHERE org_id=? AND lease=? AND step=? AND blocked IS NULL",
      )
      .bind(orgId, lease, step)
      .first<string>("execution");
    if (!execution || (receipt.kind !== "blocked" && receipt.kind !== step))
      return HttpServerResponse.empty({ status: 409 });
    let result = receipt;
    const id = yield* companyFileId(orgId);
    if (
      receipt.kind === "storage" &&
      (receipt.storage.bucket !== "plana-files-" + stage + "-" + id ||
        receipt.storage.secret !== "R2_" + id.toUpperCase() ||
        receipt.storage.reader === receipt.storage.parent)
    )
      result = { kind: "blocked", reason: "conflict" };
    if (
      receipt.kind === "executor" &&
      (legacyIds.has(receipt.executor.connection) ||
        receipt.executor.connection !== "plana-" + stage + "-" + id ||
        receipt.executor.app === receipt.executor.source)
    )
      result = { kind: "blocked", reason: "conflict" };
    if (receipt.kind === "verify") {
      const row = yield* read(db, orgId);
      if (
        !parentToken ||
        !row?.storage ||
        !row.executor ||
        legacyIds.has(row.executor.connection) ||
        !(yield* checkParent({ orgId, stage: input.stage, storage: row.storage }, parentToken))
      )
        result = { kind: "blocked", reason: "storage" };
    }
    yield* client.get(execution).signal(completed(step), result);
    return HttpServerResponse.jsonUnsafe({
      accepted: true,
      blocked: result.kind === "blocked" ? result.reason : null,
    });
  });
  const legacyAvailable = Effect.fn("Provisioning.legacyAvailable")(
    function* (connection: string) {
      return !(yield* db
        .prepare("SELECT org_id FROM plana_provisioning WHERE connection_id=?")
        .bind(connection)
        .first());
    },
    Effect.provideService(Alchemy.RuntimeContext, context),
  );
  return { command, runner, legacyAvailable };
});
