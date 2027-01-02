import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  ManagedPolicyDocument,
  type AuditLogEntry,
  type StoredOrgPolicy,
} from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Semaphore from "effect/Semaphore";
import * as Clock from "effect/Clock";
import type { PromptVersions } from "./braintrust.ts";
import { WorkspaceGrant, renewGrant } from "./provisioning/workspace.ts";
import { executorNextOrigin, Runtime } from "./provisioning/model.ts";
import {
  PolicyStorage,
  PolicyStoreError,
  type PolicyRead,
  type WritePolicyAndAuditInput,
  type WritePolicyAndAuditOutcome,
} from "./service.ts";

export type { WritePolicyAndAuditInput, WritePolicyAndAuditOutcome };

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

const RuntimeJson = Schema.fromJsonString(Runtime);
const encodeRuntime = Schema.encodeEffect(RuntimeJson);
const decodeRuntime = Schema.decodeUnknownEffect(RuntimeJson);

const PolicyJson = Schema.fromJsonString(ManagedPolicyDocument);
const encodePolicyJson = Schema.encodeEffect(PolicyJson);
const decodePolicyJson = Schema.decodeUnknownEffect(PolicyJson);

/** Per-organization SQLite Durable Object, pinned to the EU jurisdiction at call sites. */
export class OrgPolicyObject extends Cloudflare.DurableObject<
  OrgPolicyObject,
  {
    readonly rememberPrompts: (revision: string, versions: PromptVersions) => Call<void>;
    readonly promptVersions: (
      revisions: readonly string[],
    ) => Call<readonly (PromptVersions & { revision: string })[]>;
    readonly getRuntime: () => Call<(Runtime & { readonly hasWorkspaceGrant: boolean }) | null>;
    readonly workspaceAccess: (
      orgId: string,
      stage: string,
    ) => Call<{ resource: string; access: string } | null>;
    readonly activate: (runtime: Runtime, grant: WorkspaceGrant) => Call<boolean>;
    readonly getPolicy: () => Call<StoredOrgPolicy | null>;
    readonly getScopedPolicy: (orgId: string, stage: string) => Call<PolicyRead>;
    readonly writePolicyAndAudit: (
      input: WritePolicyAndAuditInput,
    ) => Call<WritePolicyAndAuditOutcome>;
    readonly listAuditLog: (limit: number) => Call<ReadonlyArray<AuditLogEntry>>;
  }
>()("PlanaOrgPolicyObject") {}

export const makeOrgPolicyHandler = Effect.fn("OrgPolicyObject.makeHandler")(function* (
  state: Cloudflare.DurableObjectState["Service"],
) {
  const sql = state.storage.sql;
  const query = <Row extends Record<string, string | number | ArrayBuffer | null>>(
    stmt: string,
    ...args: ReadonlyArray<unknown>
  ) => sql.exec<Row>(stmt, ...args).pipe(Effect.flatMap((c) => c.toArray()));

  yield* sql
    .exec(
      `CREATE TABLE IF NOT EXISTS org_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1), org_id TEXT NOT NULL, version INTEGER NOT NULL,
        etag TEXT NOT NULL, document_json TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
    )
    .pipe(Effect.asVoid);
  yield* sql
    .exec(
      `CREATE TABLE IF NOT EXISTS audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, org_id TEXT NOT NULL, scope TEXT NOT NULL,
        action TEXT NOT NULL, key TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL
      )`,
    )
    .pipe(Effect.asVoid);

  yield* state.storage.sql
    .exec(`CREATE TABLE IF NOT EXISTS company_runtime (
    id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, config TEXT NOT NULL
  )`)
    .pipe(Effect.asVoid);
  const getRuntime = Effect.fn("OrgPolicyObject.getRuntime")(function* () {
    const [row] = yield* query<{ config: string; granted: number }>(
      `SELECT r.config, g.id IS NOT NULL AS granted FROM company_runtime r
       LEFT JOIN workspace_grant g ON g.id=r.id AND g.version=r.version WHERE r.id=1`,
    );
    return row ? { ...(yield* decodeRuntime(row.config)), hasWorkspaceGrant: !!row.granted } : null;
  }, Effect.orDie);
  yield* sql
    .exec(
      "CREATE TABLE IF NOT EXISTS workspace_grant (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, data TEXT NOT NULL)",
    )
    .pipe(Effect.asVoid);
  yield* sql
    .exec(
      "CREATE TABLE IF NOT EXISTS trace_prompts (revision TEXT PRIMARY KEY, claudeAgent TEXT NOT NULL, codex TEXT NOT NULL)",
    )
    .pipe(Effect.asVoid);
  const encodeGrant = Schema.encodeEffect(Schema.fromJsonString(WorkspaceGrant));
  const decodeGrant = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceGrant));
  const lock = yield* Semaphore.make(1);
  const resourceFor = (runtime: Runtime) =>
    executorNextOrigin + "/mcp?connection=" + runtime.executor.connection;
  const getPolicy = Effect.fn("OrgPolicyObject.getPolicy")(function* () {
    const [row] = yield* query<{
      readonly orgId: string;
      readonly version: number;
      readonly etag: string;
      readonly documentJson: string;
      readonly updatedBy: string;
      readonly updatedAt: string;
    }>(
      "SELECT org_id AS orgId, version, etag, document_json AS documentJson, updated_by AS updatedBy, updated_at AS updatedAt FROM org_policy WHERE id = 1",
    );
    if (!row) return null;
    const { documentJson, ...rest } = row;
    return { ...rest, document: yield* decodePolicyJson(documentJson) };
  }, Effect.orDie);
  return {
    getRuntime,
    rememberPrompts: (revision: string, versions: PromptVersions) =>
      sql
        .exec(
          "INSERT OR IGNORE INTO trace_prompts VALUES (?, ?, ?)",
          revision,
          versions.claudeAgent,
          versions.codex,
        )
        .pipe(Effect.asVoid, Effect.orDie),
    promptVersions: (revisions: readonly string[]) =>
      query<PromptVersions & { revision: string }>(
        "SELECT revision, claudeAgent, codex FROM trace_prompts WHERE revision IN (SELECT value FROM json_each(?))",
        JSON.stringify(revisions),
      ).pipe(Effect.orDie),
    workspaceAccess: Effect.fn("OrgPolicyObject.workspaceAccess")(
      function* (orgId: string, stage: string) {
        const [row] = yield* query<{ config: string; version: number; data: string }>(
          `SELECT r.config, r.version, g.data FROM company_runtime r
           JOIN workspace_grant g ON g.id=r.id AND g.version=r.version WHERE r.id=1`,
        );
        if (!row) return null;
        const runtime = yield* decodeRuntime(row.config);
        if (runtime.orgId !== orgId || runtime.stage !== stage || runtime.version !== row.version)
          return null;
        let grant = yield* decodeGrant(row.data);
        if (grant.resource !== resourceFor(runtime)) return null;
        const now = yield* Clock.currentTimeMillis;
        if (grant.expiresAt <= now + 30_000) {
          grant = yield* renewGrant(grant, now);
          yield* sql
            .exec(
              "UPDATE workspace_grant SET data=? WHERE id=1 AND version=?",
              yield* encodeGrant(grant),
              runtime.version,
            )
            .pipe(Effect.asVoid);
        }
        return { resource: grant.resource, access: grant.access };
      },
      lock.withPermits(1),
      Effect.orElseSucceed(() => null),
    ),
    activate: Effect.fn("OrgPolicyObject.activate")(
      function* (runtime: Runtime, grant: WorkspaceGrant) {
        if (grant.resource !== resourceFor(runtime)) return false;
        const encoded = yield* encodeRuntime(runtime);
        return yield* state.storage.transaction(
          Effect.gen(function* () {
            const previous = yield* getRuntime();
            if (
              previous &&
              (previous.orgId !== runtime.orgId ||
                previous.stage !== runtime.stage ||
                previous.version > runtime.version)
            )
              return false;
            if (previous?.version === runtime.version) {
              if ((yield* encodeRuntime(previous)) !== encoded) return false;
              if (previous.hasWorkspaceGrant) return true;
            }
            yield* state.storage.sql
              .exec(
                "INSERT OR REPLACE INTO company_runtime (id, version, config) VALUES (1, ?, ?)",
                runtime.version,
                encoded,
              )
              .pipe(Effect.asVoid);
            yield* sql
              .exec(
                "INSERT OR REPLACE INTO workspace_grant (id,version,data) VALUES (1,?,?)",
                runtime.version,
                yield* encodeGrant(grant),
              )
              .pipe(Effect.asVoid);
            return true;
          }),
        );
      },
      lock.withPermits(1),
      Effect.orDie,
    ),
    getPolicy,
    getScopedPolicy: Effect.fn("OrgPolicyObject.getScopedPolicy")(function* (
      orgId: string,
      stage: string,
    ) {
      const policy = yield* getPolicy();
      const current = yield* getRuntime();
      if (current?.orgId !== orgId || current.stage !== stage) return { policy, runtime: null };
      return {
        policy,
        runtime: {
          connection: current.executor.connection,
          hasWorkspaceGrant: current.hasWorkspaceGrant,
          ...(current.reportingId ? { reportingId: current.reportingId } : {}),
        },
      };
    }),

    writePolicyAndAudit: Effect.fn("OrgPolicyObject.writePolicyAndAudit")(function* (
      input: WritePolicyAndAuditInput,
    ) {
      const documentJson = yield* encodePolicyJson(input.document);
      return yield* state.storage.transaction(
        Effect.gen(function* () {
          const [existing] = yield* query<{ readonly version: number; readonly etag: string }>(
            "SELECT version, etag FROM org_policy WHERE id = 1",
          );
          const { expectedEtag } = input;
          const conflict =
            expectedEtag === "*"
              ? !existing
              : expectedEtag === null
                ? Boolean(existing)
                : typeof expectedEtag === "string" &&
                  (existing?.etag ?? input.startingEtag) !== expectedEtag;
          if (conflict) return { _tag: "conflict" as const };

          const policy: StoredOrgPolicy = {
            orgId: input.orgId,
            version: (existing?.version ?? 0) + 1,
            etag: input.etag,
            document: input.document,
            updatedBy: input.actor,
            updatedAt: input.timestamp,
          };
          yield* sql
            .exec(
              `INSERT INTO org_policy (id, org_id, version, etag, document_json, updated_by, updated_at)
               VALUES (1, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (id) DO UPDATE SET
                 org_id = excluded.org_id, version = excluded.version, etag = excluded.etag,
                 document_json = excluded.document_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
              policy.orgId,
              policy.version,
              policy.etag,
              documentJson,
              policy.updatedBy,
              policy.updatedAt,
            )
            .pipe(Effect.asVoid);
          yield* sql
            .exec(
              "INSERT INTO audit_log (id, org_id, scope, action, key, actor, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              input.auditId,
              policy.orgId,
              "org_policy",
              existing ? "update" : "create",
              "policy",
              input.actor,
              `Updated org policy to v${policy.version} (${input.document.organization}).`,
              input.timestamp,
            )
            .pipe(Effect.asVoid);
          return { _tag: "ok" as const, policy };
        }),
      );
    }, Effect.orDie),

    listAuditLog: Effect.fn("OrgPolicyObject.listAuditLog")(function* (limit: number) {
      return yield* query<AuditLogEntry>(
        "SELECT id, org_id AS orgId, scope, action, key, actor, summary, created_at AS createdAt FROM audit_log ORDER BY seq DESC LIMIT ?",
        limit,
      );
    }, Effect.orDie),
  };
});

export const layerObject = OrgPolicyObject.make(
  Effect.map(Cloudflare.DurableObjectState, makeOrgPolicyHandler),
);

export const layerPolicyStorage = (
  objects: Effect.Success<typeof OrgPolicyObject>,
  runtimeContext: Alchemy.BaseRuntimeContext,
  runtimeStage: (orgId: string) => string | undefined,
) => {
  const objectFor = (orgId: string) => objects.jurisdiction("eu").getByName(orgId);
  const run =
    <A>(operation: string) =>
    (effect: Call<A>): Effect.Effect<A, PolicyStoreError> =>
      effect.pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.catchCause((cause) =>
          Effect.fail(
            new PolicyStoreError({
              operation,
              message: `Durable Object storage error during ${operation}.`,
              cause: Cause.squash(cause),
            }),
          ),
        ),
      );

  return Layer.succeed(
    PolicyStorage,
    PolicyStorage.of({
      getPolicy: Effect.fn("PolicyStorage.getPolicy")((orgId, scoped) => {
        const stage = scoped ? runtimeStage(orgId) : undefined;
        const object = objectFor(orgId);
        return stage === undefined
          ? object.getPolicy().pipe(
              run("getPolicy"),
              Effect.map((policy) => ({ policy, runtime: null })),
            )
          : object.getScopedPolicy(orgId, stage).pipe(run("getScopedPolicy"));
      }),
      writePolicyAndAudit: Effect.fn("PolicyStorage.writePolicyAndAudit")((input) =>
        objectFor(input.orgId).writePolicyAndAudit(input).pipe(run("writePolicyAndAudit")),
      ),
      listAuditLog: Effect.fn("PolicyStorage.listAuditLog")((orgId, limit) =>
        objectFor(orgId).listAuditLog(limit).pipe(run("listAuditLog")),
      ),
    }),
  );
};
