// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy Worker bindings expose framework-owned requirements.
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { recordSpend } from "./aiSpend.ts";
import { isDurableStage } from "./stagePolicy.ts";

export const spendDataset = Axiom.Dataset("CompanyAiSpend", {
  name: "plana-ai-spend",
  description:
    "Cloudflare AI Gateway estimated monthly USD per company. Each observation replaces the previous total.",
}).pipe(RemovalPolicy.retain(Effect.map(Alchemy.Stack, ({ stage }) => isDurableStage(stage))));

export class AiSpendWorker extends Cloudflare.Worker<AiSpendWorker, {}>()("AiSpendWorker") {}

export default AiSpendWorker.make(
  {
    name: "plana-ai-spend",
    main: import.meta.filename,
    compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
    workersDev: false,
  },
  Effect.gen(function* () {
    const gateway = yield* Cloudflare.AI.Gateway.ref("PlanaAiGateway", { stack: "PlanaPolicy" });
    const analytics = yield* Cloudflare.ApiToken.AccountApiToken("AiSpendAnalytics", {
      name: "plana-ai-spend-analytics",
      policies: [
        Output.map(gateway.accountId, (account) => ({
          effect: "allow" as const,
          permissionGroups: ["Account Analytics Read" as const],
          resources: { [`com.cloudflare.api.account.${account}`]: "*" },
        })),
      ],
    });
    const dataset = yield* spendDataset;
    const account = yield* gateway.accountId;
    const gatewayId = yield* gateway.gatewayId;
    const token = yield* analytics.value;
    const edge = yield* dataset.edgeDeploymentUrl;
    const name = yield* dataset.name;
    const ingestToken = yield* Config.Redacted("AI_SPEND_INGEST_TOKEN");
    const client = yield* HttpClient.HttpClient;
    yield* Cloudflare.Workers.cron("*/15 * * * *", ({ scheduledTime }) =>
      Effect.gen(function* () {
        yield* recordSpend({
          scheduledTime,
          account: yield* account,
          gateway: yield* gatewayId,
          token: yield* token,
          ingestUrl: new URL(`/v1/ingest/${yield* name}`, yield* edge).href,
          ingestToken,
        });
      }).pipe(
        // Alchemy's scheduled handler discards failures. Keep request headers out of logs.
        Effect.tapCause(() => Effect.logError("AI spend collection failed", { scheduledTime })),
        Effect.provideService(HttpClient.HttpClient, client),
      ),
    );
    return {};
  }).pipe(Effect.provide([Cloudflare.Workers.CronEventSourceLive, FetchHttpClient.layer])),
);
