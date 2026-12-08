// Throwaway test tool for PR #42: runs a shell command in a Daytona v2 sandbox.
// usage: DAYTONA_V2_API_KEY=... node dexec.mjs <sandboxId> "<command>"
const [, , id, cmd] = process.argv;
const key = process.env.DAYTONA_V2_API_KEY;
const base = "https://proxy.ash-1.us-east.daytona.app";
const r = await fetch(
  `${base}/toolbox/${encodeURIComponent(id)}/processes?waitMs=120000&logs=text`,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "X-Daytona-Region": id.split("-").slice(-4).join("-"),
    },
    body: JSON.stringify({ shellCommand: cmd }),
  },
);
const t = await r.text();
if (!r.ok) {
  console.log(r.status, t.slice(0, 2000));
  process.exit(1);
}
const j = JSON.parse(t);
const out = (j.logs?.frames ?? j.logs?.items ?? []).map((f) => f.data ?? f.text ?? "").join("");
console.log(out || JSON.stringify(j, null, 1).slice(0, 3000));
console.log("[exit]", j.exitCode ?? j.result?.exitCode ?? j.status);
