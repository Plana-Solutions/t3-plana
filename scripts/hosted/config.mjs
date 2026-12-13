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
