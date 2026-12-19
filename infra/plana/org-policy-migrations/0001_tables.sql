-- Durable Objects created before migration tracking already have these tables; keep IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS org_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1), org_id TEXT NOT NULL, version INTEGER NOT NULL,
  etag TEXT NOT NULL, document_json TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, org_id TEXT NOT NULL, scope TEXT NOT NULL,
  action TEXT NOT NULL, key TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS company_runtime (
  id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, config TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS workspace_grant (
  id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, data TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS trace_prompts (
  revision TEXT PRIMARY KEY, claudeAgent TEXT NOT NULL, codex TEXT NOT NULL
);
