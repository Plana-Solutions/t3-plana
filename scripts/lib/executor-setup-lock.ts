// @effect-diagnostics nodeBuiltinImport:off - Worktree setup takes this native lock before dependencies exist.
import * as NodeSqlite from "node:sqlite";

export function openExecutorSetupLock(options: {
  readonly file: string;
  readonly timeout: number;
}) {
  const db = new NodeSqlite.DatabaseSync(options.file, { timeout: options.timeout });
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
