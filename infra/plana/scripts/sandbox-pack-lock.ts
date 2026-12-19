// @effect-diagnostics nodeBuiltinImport:off - Standalone operational script helper.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";

const LOCK_WAIT_MS = 5 * 60_000;

// OS-backed POSIX advisory lock via SQLite EXCLUSIVE transaction: mutually exclusive across
// processes on macOS/Linux and released automatically by the kernel if a holder crashes.
export const withSandboxPackLock = <T>(repoRoot: string, fn: () => T): T => {
  const lockDbPath = NodePath.join(repoRoot, "infra/plana/.alchemy/stamps/sandbox-t3.lock.sqlite");
  NodeFS.mkdirSync(NodePath.dirname(lockDbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(lockDbPath);
  const nowMs = () => DateTime.nowUnsafe().epochMilliseconds;
  const deadline = nowMs() + LOCK_WAIT_MS;
  try {
    db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
    let acquired = false;
    while (!acquired) {
      try {
        db.exec("BEGIN EXCLUSIVE");
        acquired = true;
      } catch (error) {
        if (nowMs() >= deadline) {
          throw new Error(`Timed out waiting for sandbox pack lock (${lockDbPath}).`, {
            cause: error,
          });
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
    }
    try {
      return fn();
    } finally {
      try {
        db.exec("COMMIT");
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Connection closing will release the OS lock.
        }
      }
    }
  } finally {
    db.close();
  }
};
