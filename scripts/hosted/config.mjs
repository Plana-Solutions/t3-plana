import * as NodeUtil from "node:util";
import * as NodeChildProcess from "node:child_process";

// Fetch only public settings. The root dev folder also holds Worker signing
// keys and cloud credentials which must not reach Vite, builds or seeded apps.
const names = ["PLANA_AUTH_BASE_URL", "VITE_PLANA_POLICY_URL", "T3CODE_RELAY_URL"];
const secrets = JSON.parse(
  NodeChildProcess.execFileSync(
    "infisical",
    ["secrets", "get", ...names, "--env=dev", "-o", "json"],
    { encoding: "utf8", timeout: 20000 },
  ),
);
for (const name of names) {
  const value = secrets.find((item) => item.secretKey === name)?.secretValue;
  if (!value) throw Error("Missing Infisical dev setting " + name);
  process.env[name] = value;
}
process.env.VITE_PLANA_AUTH_URL = process.env.PLANA_AUTH_BASE_URL;
process.env.VITE_T3CODE_RELAY_URL = process.env.T3CODE_RELAY_URL;
process.env.PLANA_LOCAL_PREVIEW = "1";
process.env.VITE_HOSTED_APP_CHANNEL = "latest";

delete process.env.PLANA_AGENT_ROLE;
const args = process.argv.slice(3);
if (args.includes("--agent") || args.some((a) => a === "--role" || a.startsWith("--role="))) {
  const {
    values: { agent, role },
  } = NodeUtil.parseArgs({
    args,
    options: { agent: { type: "boolean" }, role: { type: "string", default: "admin" } },
  });
  if (!agent || !["member", "admin"].includes(role))
    throw Error("Use dev:hosted --agent [--role admin|member] without sharing or host overrides.");
  // The browser stores its last linked environment per origin.
  delete process.env.T3CODE_PORT_OFFSET;
  process.env.T3CODE_DEV_INSTANCE = "plana-agent-" + role + "-" + import.meta.dirname;
  process.env.PLANA_AGENT_ROLE = role;
  process.argv.splice(3);
}
