import * as NodeChildProcess from "node:child_process";

// This process exits before the browser gets its session. The provisioning key
// never enters the web server's environment, command line or browser.
const [scope, role] = process.argv.slice(2);
if (!/^[a-f0-9]{32}$/.test(scope) || !["admin", "member"].includes(role))
  throw Error("Invalid test identity");
const key = NodeChildProcess.execFileSync(
  "infisical",
  ["secrets", "get", "PLANA_AUTH_SETUP_TOKEN", "--env=dev", "--plain"],
  {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 20000,
  },
).trim();
if (!key) throw Error("Missing dev provisioning key");
const response = await fetch(
  "https://plana-policy-api-dev.plana-marketing-site.workers.dev/api/plana-auth/plana/agent-session",
  {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ scope, role }),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  },
);
if (!response.ok || (await response.json()).id !== "agent-" + scope + "-" + role)
  throw Error("Agent provisioning failed (" + response.status + ")");
const cookies = response.headers
  .getSetCookie()
  .filter((value) => value.startsWith("__Secure-better-auth."));
if (!cookies.some((value) => value.startsWith("__Secure-better-auth.session_token=")))
  throw Error("Missing agent session");
process.stdout.write(JSON.stringify(cookies));
