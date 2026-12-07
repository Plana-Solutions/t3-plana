import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

const PROD_HOST = "dashboard.planasolutions.ai";

// The hosted web client: apps/web's static build, served by Cloudflare's asset layer.
// Upstream hosts the same build on Vercel (apps/web/vercel.ts); Plana has one channel, so
// it needs only the SPA fallback, not upstream's latest/nightly router.
export const PlanaWeb = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const prod = stage === "prod";
  return yield* Cloudflare.Website.StaticSite("PlanaWeb", {
    name: prod ? "plana-web" : `plana-web-${stage}`,
    cwd: "../..",
    command: `sh infra/plana/scripts/build-web.sh ${prod ? `https://${PROD_HOST}` : ""}`.trim(),
    outdir: "apps/web/dist",
    // The build reads sibling workspace packages, which the default memo scope misses.
    memo: false,
    assets: { notFoundHandling: "single-page-application" },
    ...(prod ? { domain: PROD_HOST } : {}),
  });
});
