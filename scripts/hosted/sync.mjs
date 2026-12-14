import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeTimersPromises from "node:timers/promises";
import { configureFiles } from "./files.mjs";
import { dial } from "./bridge.mjs";

const hash = (data) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const agent = process.env.PLANA_AGENT_ROLE;
const scope = NodeFS.readFileSync(
  agent ? ".local/hosted/agent-worktree" : ".local/hosted/worktree",
  "utf8",
);
const subject = process.env.PLANA_DEV_SUBJECT;
if (
  !/^[a-f0-9]{32}$/.test(scope) ||
  (agent && subject !== "wt-" + scope + "-agent-" + scope + "-" + agent) ||
  !subject?.startsWith("wt-" + scope + "-") ||
  !/^wt-[a-f0-9]{32}-[A-Za-z0-9_-]+$/.test(subject)
)
  throw Error("Invalid worktree subject");
const name = "env-" + hash(subject).slice(0, 24);
const labels = { "plana.worktree": scope, "t3.environment_id": name, "t3.user_id": subject };
const secret = (command, args) =>
  NodeChildProcess.execFileSync(command, args, {
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 20000,
  })
    .toString()
    .trim();
const readSecret = (key, path) =>
  secret("infisical", ["secrets", "get", key, "--env=dev", "--path=" + path, "--plain"]);
const token = readSecret("DAYTONA_SANDBOX_WAKE_API_KEY", "/sandbox-wake");
const bundle = NodeFS.readFileSync(".local/hosted/t3.tgz");
const supervisor = NodeFS.readFileSync("scripts/hosted/server.mjs");
const bridge = NodeFS.readFileSync("scripts/hosted/bridge.mjs");
const release = hash(hash(bundle) + hash(supervisor) + hash(bridge));
const root = "/opt/plana-dev";
const runtime = "/run/plana-dev";
const ctrl = "https://api.daytona.com";
const ts = "./tailscale --socket=/run/plana-dev/t.sock";

async function api(url, body, method = body ? "POST" : "GET") {
  const headers = { Authorization: "Bearer " + token };
  if (body) headers["Idempotency-Key"] = crypto.randomUUID();
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const response = await fetch(url, {
    headers,
    method,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw Error("Daytona request failed (" + response.status + ")");
  return response.json();
}

async function find() {
  const params = new URLSearchParams({
    labels: JSON.stringify(labels),
    name_prefix: name,
    limit: "2",
  });
  const result = await api(ctrl + "/sandboxes/search?" + params);
  if (!result.sandboxes.length) return;
  if (result.total !== 1) throw Error("Ambiguous sandbox");
  const id = result.sandboxes[0].id;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Invalid sandbox ID");
  const target = await api(ctrl + "/sandboxes/" + id);
  if (
    target.id !== id ||
    target.name !== name ||
    !Object.entries(labels).every(([k, v]) => target.labels?.[k] === v)
  )
    throw Error("Sandbox identity mismatch");
  if (target.status !== "running") return;
  const url = new URL(target.toolbox_proxy_url);
  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".daytona.app") ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash
  )
    throw Error("Unexpected toolbox origin");
  const base = url.href + "/" + id;
  return {
    id,
    org: target.labels["plana.org_id"],
    async run(script) {
      const result = await api(base + "/processes?waitMs=45000&logs=text", {
        kind: "exec",
        argv: ["sh", "-ec", script],
      });
      if (result.exitCode !== 0) throw Error("Sandbox setup failed at " + script.split("\n")[0]);
      return result.logs?.frames
        .filter((f) => f.channel === "stdout")
        .map((f) => f.data)
        .join("")
        .trim();
    },
    async upload(files) {
      const form = new FormData();
      for (const [i, [path, data]] of Object.entries(files).entries()) {
        form.append("files[" + i + "].path", path);
        form.append("files[" + i + "].file", new Blob([data]), path);
      }
      await api(base + "/files/bulk-upload?atomic=true", form);
    },
  };
}

async function install(target) {
  const current = await target.run(`# inspect release
    mkdir -p -m700 ${root} ${runtime}
    readlink ${root}/current || true`);
  if (current === release) return;
  await target.upload({
    [root + "/" + release + ".tgz"]: bundle,
    [root + "/" + release + ".mjs"]: supervisor,
    [root + "/" + release + ".bridge.mjs"]: bridge,
  });
  await target.run(`# stage server and dependencies
    cd ${root}
    echo "${hash(bundle)}  ${release}.tgz" | sha256sum -c -
    stage=$(mktemp -d)
    tar xzf ${release}.tgz -C "$stage" --strip-components=1
    mv ${release}.mjs "$stage/server.mjs"
    mv ${release}.bridge.mjs "$stage/bridge.mjs"
    rm ${release}.tgz
    for candidate in current /usr/local/lib/node_modules/t3; do
      if test -d "$candidate/node_modules" && test "$(jq -Sc .dependencies "$stage/package.json")" = "$(jq -Sc .dependencies "$candidate/package.json")"; then
        ln -s "$(realpath "$candidate/node_modules")" "$stage/node_modules"
        break
      fi
    done
    test -d "$stage/node_modules" || npm install --prefix "$stage" --omit=dev --no-audit --no-fund
    test -s "$stage/dist/bin.mjs"
    if test -d ${release}; then rm -rf "$stage"; else mv "$stage" ${release}; fi
    ln -s ${release} ".next-$$"
    mv -Tf ".next-$$" current`);
  console.log("[hosted] Checkout server staged. Active turns finish before restart.");
}

async function connect(target) {
  const host = "plana-dev-" + hash(target.id).slice(0, 20);
  const key = NodeCrypto.randomBytes(32);
  const status = await target.run(`# inspect private connection
    cd ${runtime}
    if ! test -x tailscaled; then
      curl -fsSL --max-time 25 https://pkgs.tailscale.com/stable/tailscale_1.104.4_amd64.tgz -o vpn.tgz
      echo "624ea093d47d62cf56f17b8332d74b8decda4a1faa610ebc60a1de334b2b3dc9  vpn.tgz" | sha256sum -c - >/dev/null
      tar xzf vpn.tgz --strip-components=1
      rm vpn.tgz
    fi
    ${ts} status --json 2>/dev/null | jq -r .BackendState || true`);
  const files = { [runtime + "/key"]: key };
  if (status !== "Running")
    files[runtime + "/enroll"] = secret(
      NodeOS.homedir() + "/.agents/skills/tailscale/scripts/mintkey",
      ["tag:sandbox", "true"],
    );
  await target.upload(files);
  const dnsName = await target.run(`# connect private Executor
    cd ${runtime}
    if test -f enroll; then
      trap 'rm -f enroll' EXIT
      if ! ${ts} status --json >/dev/null 2>&1; then
        ./tailscaled --state=mem: --tun=userspace-networking --socket=${runtime}/t.sock >vpn.log 2>&1 </dev/null &
      fi
      ${ts} up --accept-dns=false --hostname=${host} --auth-key=file:${runtime}/enroll --timeout=15s >/dev/null
    fi
    ${ts} serve --bg --tcp=443 tcp://127.0.0.1:49174 >/dev/null
    ${ts} status --json | jq -r .Self.DNSName`);
  if (
    !dnsName?.startsWith(host) ||
    !/^plana-dev-[a-f0-9]{20}(-[0-9]+)?\.manatee-hue\.ts\.net\.$/.test(dnsName)
  )
    throw Error("Unexpected sandbox tailnet identity");
  const socket = dial({
    host: dnsName.slice(0, -1),
    port: 443,
    key,
    registration: agent ? ".local/executor-agent/server.json" : ".local/executor/server.json",
  });
  socket.on("error", () => socket.destroy());
  try {
    await NodeEvents.once(socket, "secureConnect", { signal: AbortSignal.timeout(16000) });
    console.log("[hosted] Private worktree Executor connected.");
    await NodeEvents.once(socket, "close");
  } finally {
    socket.destroy();
  }
}

let lastActivity = 0;
process.on("message", async (message) => {
  if (message !== "activity" || Date.now() - lastActivity < 60000) return;
  lastActivity = Date.now();
  try {
    const target = await find();
    if (!target) return;
    const url = ctrl + "/sandboxes/" + target.id;
    await api(url + "/reset-idle-timer", {});
    await api(url + "/lifecycle-policy", { timeout_seconds: 3600 }, "PATCH");
  } catch {
    console.error("[hosted] Could not renew the active dev sandbox.");
  }
});

process.on("disconnect", () => process.exit(0));
if ((await api(ctrl + "/api-keys/current")).context.project_name !== "plana-dev")
  throw Error("Daytona project is not plana-dev");
let attempt = 0;
while (process.connected) {
  try {
    const target = await find();
    if (target) {
      await configureFiles({ org: target.org, scope, readSecret, agent });
      await install(target);
      await connect(target);
      attempt = 0;
    }
  } catch (error) {
    if (attempt % 5 === 0) console.error("[hosted]", error.message.split("\n")[0]);
  }
  await NodeTimersPromises.setTimeout(Math.min(15000, 1000 * 2 ** Math.min(attempt++, 4)));
}
