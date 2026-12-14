// Runs under sandbox-boot in a worktree sandbox. Only this process owns the
// server child. A new release waits for active runs to finish before switching.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { listen } from "./bridge.mjs";

// Older running releases already have a standalone bridge until their next reboot.
if (!NodeFS.existsSync("/run/plana-dev/bridge.mjs")) {
  listen(() => {
    try {
      return NodeFS.readFileSync("/run/plana-dev/key");
    } catch {
      return null;
    }
  });
}

const current = "/opt/plana-dev/current";
const release = NodeFS.realpathSync(current);
const child = NodeChildProcess.spawn(
  process.execPath,
  [NodePath.join(release, "dist/bin.mjs"), ...process.argv.slice(2)],
  {
    stdio: "inherit",
  },
);
const stop = () => child.kill("SIGTERM");
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
child.once("exit", (code) => process.exit(code ?? 0));
const timer = setInterval(() => {
  try {
    if (NodeFS.realpathSync(current) === release) return;
    const db = new NodeSqlite.DatabaseSync(
      NodePath.join(process.env.T3CODE_HOME, "userdata/statev2.sqlite"),
      {
        readOnly: true,
      },
    );
    try {
      if (
        db
          .prepare(
            "SELECT 1 FROM orchestration_v2_projection_runs WHERE status IN ('preparing','starting','running') LIMIT 1",
          )
          .get()
      )
        return;
    } finally {
      db.close();
    }
    clearInterval(timer);
    stop();
  } catch {
    // Restore, migration or a busy database is never evidence that a restart is safe.
  }
}, 3000);
