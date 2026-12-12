-- Assignment and the runner's current work item are one row. The unique
-- constraints span organizations, unlike the per-company Durable Object.
CREATE TABLE plana_provisioning (
  org_id TEXT PRIMARY KEY NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  execution TEXT,
  step TEXT NOT NULL DEFAULT 'starting',
  lease TEXT,
  claimed_at INTEGER,
  blocked TEXT,
  storage TEXT,
  executor TEXT,
  connection_id TEXT UNIQUE,
  app_id TEXT UNIQUE,
  bot_id TEXT UNIQUE,
  group_id TEXT UNIQUE,
  bucket TEXT UNIQUE,
  verified_at INTEGER
);
