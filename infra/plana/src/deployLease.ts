import * as CloudflareD1 from "@distilled.cloud/cloudflare/d1";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { isEphemeralPreviewStage } from "./stagePolicy.ts";

const DEPLOY_LOCK_DB_NAME = "plana-deploy-locks";
const MUTATION_LEASE_TTL_MS = 15 * 60 * 1000;
export const MUTATION_LEASE_RENEW_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_SERVER_NOW_MS_SQL = "(CAST(strftime('%s', 'now') AS INTEGER) * 1000)";

export class DeployLeaseError extends Schema.TaggedError<
  DeployLeaseError,
  { readonly brand: unique symbol }
>()("DeployLeaseError", { message: Schema.String }) {}

const LeaseRowSchema = Schema.Struct({
  lock_key: Schema.String,
  owner_id: Schema.String,
  commit_sha: Schema.String,
  acquired_at: Schema.String,
  expires_at_ms: Schema.Number,
  now_ms: Schema.Number,
});

const decodeLeaseRow = Schema.decodeUnknownSync(LeaseRowSchema);

export interface MutationLeaseRecord {
  readonly lockKey: string;
  readonly ownerId: string;
  readonly commitSha: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly serverNowMs: number;
}

const rowToLeaseRecord = (row: unknown): MutationLeaseRecord => {
  const decoded = decodeLeaseRow(row);
  return {
    lockKey: decoded.lock_key,
    ownerId: decoded.owner_id,
    commitSha: decoded.commit_sha,
    acquiredAt: decoded.acquired_at,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(decoded.expires_at_ms)),
    expiresAtMs: decoded.expires_at_ms,
    serverNowMs: decoded.now_ms,
  };
};

export interface LeaseSqlExecutor {
  readonly query: (
    sql: string,
    params?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<unknown>, DeployLeaseError>;
}

/**
 * Computes the canonical lock key for a stack/stage pair.
 * Ephemeral previews share one lifecycle lock (`preview:<stage>`) across all stacks so preview
 * deploy, preview destroy, and single-stack preview mutations can never interleave.
 */
export const mutationLockKey = (stackName: string, stage: string): string =>
  isEphemeralPreviewStage(stage) ? `preview:${stage}` : `stack:${stackName}:${stage}`;

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS deploy_leases (
  lock_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
)`;

const RELEASE_CAS_SQL = `
DELETE FROM deploy_leases
WHERE lock_key = ? AND owner_id = ?
RETURNING lock_key`;

/**
 * Atomic compare-and-swap mutation lease store backed by SQLite / Cloudflare D1.
 * Every acquire, renew, expiry check, and release executes atomically against D1's server clock
 * so operator clock skew can never break mutual exclusion.
 */
export const makeAtomicLeaseStore = (
  sql: LeaseSqlExecutor,
  options?: { readonly serverNowMsSql?: string },
) => {
  const nowSql = options?.serverNowMsSql ?? DEFAULT_SERVER_NOW_MS_SQL;
  const acquiredAtSql = `strftime('%Y-%m-%dT%H:%M:%SZ', ${nowSql} / 1000, 'unixepoch')`;

  const acquireCasSql = `
INSERT INTO deploy_leases (lock_key, owner_id, commit_sha, acquired_at, expires_at_ms)
VALUES (?, ?, ?, ${acquiredAtSql}, ${nowSql} + CAST(? AS INTEGER))
ON CONFLICT(lock_key) DO UPDATE SET
  owner_id = excluded.owner_id,
  commit_sha = excluded.commit_sha,
  acquired_at = excluded.acquired_at,
  expires_at_ms = excluded.expires_at_ms
WHERE deploy_leases.expires_at_ms <= ${nowSql} OR deploy_leases.owner_id = excluded.owner_id
RETURNING lock_key, owner_id, commit_sha, acquired_at, expires_at_ms, ${nowSql} AS now_ms`;

  const acquireBreakSql = `
INSERT INTO deploy_leases (lock_key, owner_id, commit_sha, acquired_at, expires_at_ms)
VALUES (?, ?, ?, ${acquiredAtSql}, ${nowSql} + CAST(? AS INTEGER))
ON CONFLICT(lock_key) DO UPDATE SET
  owner_id = excluded.owner_id,
  commit_sha = excluded.commit_sha,
  acquired_at = excluded.acquired_at,
  expires_at_ms = excluded.expires_at_ms
RETURNING lock_key, owner_id, commit_sha, acquired_at, expires_at_ms, ${nowSql} AS now_ms`;

  const readLeaseSql = `
SELECT lock_key, owner_id, commit_sha, acquired_at, expires_at_ms, ${nowSql} AS now_ms
FROM deploy_leases
WHERE lock_key = ?`;

  const renewCasSql = `
UPDATE deploy_leases
SET expires_at_ms = ${nowSql} + CAST(? AS INTEGER)
WHERE lock_key = ? AND owner_id = ? AND expires_at_ms > ${nowSql}
RETURNING lock_key, owner_id, commit_sha, acquired_at, expires_at_ms, ${nowSql} AS now_ms`;

  const init = Effect.fn("DeployLease.init")(function* () {
    yield* sql.query(CREATE_TABLE_SQL);
  });

  const read = Effect.fn("DeployLease.read")(function* (lockKey: string) {
    const rows = yield* sql.query(readLeaseSql, [lockKey]);
    return rows.length > 0 ? rowToLeaseRecord(rows[0]) : undefined;
  });

  const acquire = Effect.fn("DeployLease.acquire")(function* (input: {
    readonly lockKey: string;
    readonly ownerId: string;
    readonly commitSha: string;
    readonly breakLease: boolean;
    readonly ttlMs?: number;
  }) {
    const ttlMs = input.ttlMs ?? MUTATION_LEASE_TTL_MS;
    const rows = input.breakLease
      ? yield* sql.query(acquireBreakSql, [
          input.lockKey,
          input.ownerId,
          input.commitSha,
          String(ttlMs),
        ])
      : yield* sql.query(acquireCasSql, [
          input.lockKey,
          input.ownerId,
          input.commitSha,
          String(ttlMs),
        ]);

    if (rows.length > 0) {
      return { acquired: true as const, lease: rowToLeaseRecord(rows[0]) };
    }
    const holder = yield* read(input.lockKey);
    return { acquired: false as const, holder: holder ?? null };
  });

  const checkHeld = Effect.fn("DeployLease.checkHeld")(function* (
    lockKey: string,
    ownerId: string,
  ) {
    const current = yield* read(lockKey);
    if (!current || current.ownerId !== ownerId) {
      return { held: false as const, holder: current ?? null, expired: false };
    }
    if (current.expiresAtMs <= current.serverNowMs) {
      return { held: false as const, holder: current, expired: true };
    }
    return { held: true as const, lease: current };
  });

  const renew = Effect.fn("DeployLease.renew")(function* (
    lockKey: string,
    ownerId: string,
    ttlMs: number = MUTATION_LEASE_TTL_MS,
  ) {
    const rows = yield* sql.query(renewCasSql, [String(ttlMs), lockKey, ownerId]);
    if (rows.length > 0) {
      return { held: true as const, lease: rowToLeaseRecord(rows[0]) };
    }
    const current = yield* read(lockKey);
    const expired =
      current !== undefined &&
      current.ownerId === ownerId &&
      current.expiresAtMs <= current.serverNowMs;
    return { held: false as const, holder: current ?? null, expired };
  });

  const release = Effect.fn("DeployLease.release")(function* (lockKey: string, ownerId: string) {
    const rows = yield* sql.query(RELEASE_CAS_SQL, [lockKey, ownerId]);
    return rows.length > 0;
  });

  return { init, read, acquire, checkHeld, renew, release };
};

export type AcquiredLeaseResult =
  | {
      readonly acquired: true;
      readonly lease: MutationLeaseRecord;
      readonly acquireStartMs: number;
    }
  | { readonly acquired: false; readonly holder: MutationLeaseRecord | null };

/**
 * Brackets lease acquisition and usage inside one `Effect.acquireUseRelease`.
 * If acquisition is interrupted or fails ambiguously after SQLite/D1 may have already committed
 * the row, an uninterruptible owner-conditional release cleans up only this run's `ownerId`.
 */
export const withAcquiredLease = <A, E, R>(
  store: Pick<ReturnType<typeof makeAtomicLeaseStore>, "acquire" | "release">,
  input: {
    readonly lockKey: string;
    readonly ownerId: string;
    readonly commitSha: string;
    readonly breakLease: boolean;
    readonly ttlMs?: number;
  },
  onReleaseError: (error: DeployLeaseError) => Effect.Effect<void>,
  use: (acquisition: AcquiredLeaseResult) => Effect.Effect<A, E, R>,
) => {
  const releaseBestEffort = store
    .release(input.lockKey, input.ownerId)
    .pipe(Effect.asVoid, Effect.catch(onReleaseError));

  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const acquireStartMs = Number(process.hrtime.bigint() / 1_000_000n);
      const result = yield* restore(store.acquire(input)).pipe(
        Effect.onExit((exit) => (Exit.isFailure(exit) ? releaseBestEffort : Effect.void)),
      );
      const acquisition: AcquiredLeaseResult = result.acquired
        ? { acquired: true, lease: result.lease, acquireStartMs }
        : { acquired: false, holder: result.holder };
      return yield* restore(use(acquisition)).pipe(
        Effect.ensuring(acquisition.acquired ? releaseBestEffort : Effect.void),
      );
    }),
  );
};

/**
 * Ensures the account-scoped `plana-deploy-locks` D1 database exists and returns an atomic lease store.
 */
export const openCloudflareLeaseStore = Effect.fn("DeployLease.openCloudflare")(function* (input: {
  readonly accountId: string;
  readonly context: unknown;
}) {
  const findDatabase = () =>
    CloudflareD1.listDatabases({ accountId: input.accountId, name: DEPLOY_LOCK_DB_NAME }).pipe(
      Effect.provideContext(input.context as never),
      Effect.map((response) =>
        (response.result ?? []).find((db) => db.name === DEPLOY_LOCK_DB_NAME && db.uuid),
      ),
      Effect.mapError(
        (error) =>
          new DeployLeaseError({
            message: `Failed to list Cloudflare D1 lock database '${DEPLOY_LOCK_DB_NAME}': ${error instanceof Error ? error.message : String(error)}`,
          }),
      ),
    );

  let database = yield* findDatabase();
  if (!database?.uuid) {
    const created = yield* CloudflareD1.createDatabase({
      accountId: input.accountId,
      name: DEPLOY_LOCK_DB_NAME,
    }).pipe(
      Effect.provideContext(input.context as never),
      Effect.map((db) => (db.uuid ? db : undefined)),
      // Another operator may have created the lock database concurrently; re-list on conflict.
      Effect.catch(() => findDatabase()),
    );
    database = created ?? (yield* findDatabase());
  }
  if (!database?.uuid) {
    return yield* new DeployLeaseError({
      message: `Unable to provision or resolve Cloudflare D1 lock database '${DEPLOY_LOCK_DB_NAME}'.`,
    });
  }
  const databaseId = database.uuid;

  const executor: LeaseSqlExecutor = {
    query: (sql, params) =>
      CloudflareD1.queryDatabase({
        accountId: input.accountId,
        databaseId,
        sql,
        ...(params ? { params: [...params] } : {}),
      }).pipe(
        Effect.provideContext(input.context as never),
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (error) =>
            new DeployLeaseError({
              message: `Cloudflare D1 lease query failed: ${error instanceof Error ? error.message : String(error)}`,
            }),
        ),
        Effect.flatMap((response) => {
          const first = response.result[0];
          if (first && first.success === false) {
            return Effect.fail(
              new DeployLeaseError({
                message: "Cloudflare D1 lease query returned success=false.",
              }),
            );
          }
          return Effect.succeed(first?.results ?? []);
        }),
      ),
  };

  const store = makeAtomicLeaseStore(executor);
  yield* store.init();
  return store;
});
