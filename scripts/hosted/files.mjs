import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

// The seeded property app belongs to the checkout. Never repoint a running
// app (and the other browsers sharing it) when another organization signs in.
export async function configureFiles({ org, scope, readSecret, agent }) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(org ?? "") || !/^[a-f0-9]{32}$/.test(scope))
    throw Error("Invalid worktree storage identity");
  if (agent && org !== "agent-" + scope) throw Error("Agent organization mismatch");
  const bucketOrg = agent ? "plana-agent-tests" : org;
  if (!agent && !JSON.parse(readSecret("PLANA_FILE_ORGS", "/")).includes(org))
    throw Error("No dev bucket provisioned for this organization");
  const id = NodeCrypto.createHash("sha256")
    .update(bucketOrg)
    .digest("hex")
    .slice(0, 24)
    .toUpperCase();
  const reader = JSON.parse(readSecret("R2_" + id, "/executor-files"));
  if (
    reader.R2_ORG_PREFIX !== "orgs/" + bucketOrg + "/" ||
    !/^https:\/\/[a-f0-9]{32}\.eu\.r2\.cloudflarestorage\.com$/.test(reader.R2_ENDPOINT) ||
    !/^planapolicy-companyfiles[a-z0-9-]+$/.test(reader.R2_BUCKET) ||
    !reader.R2_ACCESS_KEY_ID ||
    !reader.R2_SECRET_ACCESS_KEY
  )
    throw Error("Invalid dev file reader");
  const read = (name) =>
    JSON.parse(
      NodeFS.readFileSync(
        (agent ? ".local/executor-agent/" : ".local/executor/") + name + ".json",
        "utf8",
      ),
    );
  const app = Object.values(read("seed-state")).find((entry) => entry.slug === "property-base");
  const { url, password } = read("server");
  if (
    !app?.local ||
    !password ||
    new URL(url).hostname !== "127.0.0.1" ||
    new URL(url).protocol !== "http:"
  )
    throw Error("Missing worktree Executor app");
  const path = new URL(
    "/dashboard/api/apps-host/apps/" + encodeURIComponent(app.local) + "/settings",
    url,
  );
  const local = async (field, value) => {
    const response = await fetch(field ? path.href + "/" + field : path, {
      method: field ? "PUT" : "GET",
      headers: { authorization: "Bearer " + password, "content-type": "application/json" },
      body: field ? JSON.stringify({ value }) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error("Local Executor settings unavailable (" + response.status + ")");
    return response;
  };
  const expected = {
    R2_ENDPOINT: reader.R2_ENDPOINT,
    R2_BUCKET: reader.R2_BUCKET,
    R2_ORG_PREFIX: "worktrees/" + scope + "/orgs/" + org + "/",
    R2_ACCESS_KEY_ID: reader.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: reader.R2_SECRET_ACCESS_KEY,
  };
  const { settings } = await (await local()).json();
  const missing = [];
  for (const [name, value] of Object.entries(expected)) {
    const field = settings.find((f) => f.name === name);
    const kind = name.includes("KEY") ? "secret" : "text";
    if (field?.kind !== kind || (kind === "text" && field.set && field.value !== value))
      throw Error(
        "Executor file settings conflict. Use a separate worktree for this organization.",
      );
    if (!field.set) missing.push(name);
  }
  const lock = agent ? ".local/hosted/agent-file-scope" : ".local/hosted/file-scope";
  if (!NodeFS.existsSync(lock))
    NodeFS.writeFileSync(lock, expected.R2_ORG_PREFIX, { flag: "wx", mode: 0o600 });
  if (NodeFS.readFileSync(lock, "utf8") !== expected.R2_ORG_PREFIX)
    throw Error("This worktree belongs to another organization");
  for (const field of missing) await local(field, expected[field]);
}
