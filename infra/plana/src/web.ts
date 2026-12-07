import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const PROD_HOST = "dashboard.planasolutions.ai";

// Public settings baked into the bundle (scripts/lib/public-config.ts reads them). They come
// from the stack's secrets, which a CI build does not otherwise see; prod needs sign-in and relay.
const PUBLIC_BUILD_CONFIG = [
  ["T3CODE_CLERK_PUBLISHABLE_KEY", true],
  ["T3CODE_RELAY_URL", true],
  ["T3CODE_CLERK_JWT_TEMPLATE", false],
  ["T3CODE_CLERK_CLI_OAUTH_CLIENT_ID", false],
] as const;

// The hosted web client: apps/web's static build, served by Cloudflare's asset layer.
// Upstream hosts the same build on Vercel (apps/web/vercel.ts); Plana has one channel, so
// it needs only the SPA fallback, not upstream's latest/nightly router.
export const PlanaWeb = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const prod = stage === "prod";
  const env: Record<string, string> = {};
  for (const [name, requiredInProd] of PUBLIC_BUILD_CONFIG) {
    const value =
      prod && requiredInProd
        ? Option.some(yield* Config.NonEmptyString(name))
        : yield* Config.option(Config.NonEmptyString(name));
    if (Option.isSome(value)) env[name] = value.value;
  }
  return yield* Cloudflare.Website.StaticSite("PlanaWeb", {
    name: prod ? "plana-web" : `plana-web-${stage}`,
    cwd: "../..",
    command: `sh infra/plana/scripts/build-web.sh ${prod ? `https://${PROD_HOST}` : ""}`.trim(),
    outdir: "apps/web/dist",
    // The build reads sibling workspace packages, which the default memo scope misses.
    memo: false,
    env,
    assets: { notFoundHandling: "single-page-application" },
    ...(prod ? { domain: PROD_HOST } : {}),
  });
});
