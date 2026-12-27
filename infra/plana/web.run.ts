// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { PLANA_AUTH_BASE_PATH } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Command from "alchemy/Command";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { DASHBOARD_ZONE, dashboardHost, policyOrigin } from "./src/policyOrigin.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";

const RelayUrl = Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+$/));

const Jwks = Schema.Struct({ keys: Schema.NonEmptyArray(Schema.Unknown) });
const RelayHealth = Schema.Struct({ ok: Schema.Literal(true) });

const liveCheck = <S extends Schema.Top>(url: string, schema: S) =>
  HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
    Effect.retry({ times: 3, schedule: Schedule.spaced("2 seconds") }),
    Effect.provide(FetchHttpClient.layer),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

export default Alchemy.Stack(
  "PlanaWeb",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/"),
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const { adopt } = yield* AlchemyContext;
    const host = dashboardHost(stage);
    const origin = `https://${host}`;
    const relayUrl = (yield* Config.schema(RelayUrl, "T3CODE_RELAY_URL")).replace(/\/$/, "");
    const commit = Option.getOrUndefined(
      yield* Config.option(Config.String("PLANA_WEB_COMMIT")),
    )?.slice(0, 12);

    // The deploy workflow sets PLANA_WEB_PROMOTE only for main's pristine tip.
    let promote = yield* Config.Boolean("PLANA_WEB_PROMOTE").pipe(Config.withDefault(false));
    if (promote) {
      // The bundle gates every route behind BetterAuth and the relay, so a broken one stays staged.
      const jwksUrl = `${origin}${PLANA_AUTH_BASE_PATH}/jwks`;
      const healthUrl = `${relayUrl}/health`;
      const failures = [
        (yield* liveCheck(jwksUrl, Jwks)) ? [] : [`BetterAuth JWKS is not live at ${jwksUrl}`],
        (yield* liveCheck(healthUrl, RelayHealth)) ? [] : [`Relay health failed at ${healthUrl}`],
      ].flat();
      for (const failure of failures) {
        yield* Console.log(`::warning::${failure}; staging this build.`);
      }
      promote = failures.length === 0;
    }
    // Adopting the wrangler-created Worker deploys at 100% whatever `traffic` says.
    if (adopt && !promote) {
      return yield* Effect.die(
        "--adopt puts this build live; run it with PLANA_WEB_PROMOTE=true once the live checks pass",
      );
    }

    const build = yield* Command.Build("Build", {
      command:
        "vp run --filter @t3tools/web build && node scripts/apply-web-brand-assets.ts --channel latest",
      shell: true,
      cwd: `${import.meta.dirname}/../..`,
      outdir: "apps/web/dist",
      // Hashing every workspace file under cwd costs more than rebuilding.
      memo: false,
      env: {
        // VITE_HOSTED_APP_CHANNEL stays unset: its switcher needs apps/web/vercel.ts's channel route.
        VITE_HOSTED_APP_URL: origin,
        // The policy Worker serves sign-in on the dashboard's own host (src/worker.ts).
        VITE_PLANA_AUTH_URL: origin,
        VITE_PLANA_POLICY_URL: policyOrigin(stage),
        T3CODE_RELAY_URL: relayUrl,
      },
    });

    const web = yield* Cloudflare.Worker("Web", {
      name: stage === "prod" ? "plana-dashboard-web" : `plana-dashboard-web-${stage}`,
      compatibility: { date: "2026-11-09" },
      assets: { directory: build.outdir, notFoundHandling: "single-page-application" },
      // The zone redirects GET and HEAD on the old host, which must stay attached.
      domain: stage === "dev" ? { name: host, aliases: [`dashboard-dev.${DASHBOARD_ZONE}`] } : host,
      workersDev: false,
      version: {
        traffic: promote ? 100 : 0,
        ...(commit === undefined ? {} : { message: commit, tag: commit }),
      },
    });
    return { url: web.url, promoted: promote };
  }),
);
