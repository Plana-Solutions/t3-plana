// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned requirements.
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { spendQuery } from "./src/aiSpend.ts";
import WorkerLayer, { AiSpendWorker, spendDataset } from "./src/aiSpendWorker.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";

export default Alchemy.Stack(
  "PlanaAiSpend",
  {
    providers: Axiom.providers().pipe(Layer.provideMerge(Cloudflare.providers())),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/ai-spend"),
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    if (stage !== "prod" || (yield* Config.String("AXIOM_ORG_ID")) !== "plana-lpin") {
      return yield* Effect.die("Spend warnings require the Plana production Axiom organization");
    }
    const dataset = yield* spendDataset;
    const monitors = [];
    for (const threshold of [50, 100]) {
      const monitor = yield* Axiom.Monitor(`MonthlySpend${threshold}`, {
        name: `Plana AI · $${threshold} monthly company spend`,
        description:
          "Estimated USD for this company and UTC month. Usage continues without a cutoff.",
        type: "NewValues",
        aplQuery: Output.map(dataset.name, (name) => spendQuery(name, threshold)),
        trackedValue: "companyMonth",
        lookbackDays: 60,
        backfillDays: 0,
        intervalMinutes: 5,
        rangeMinutes: 60,
        notifierIds: ["UH286HoYH0MLw7v2eG"],
      });
      monitors.push(monitor.id);
    }
    const worker = yield* AiSpendWorker;
    return { worker: worker.workerName, dataset: dataset.name, monitors };
  }).pipe(Effect.provide(WorkerLayer)),
);
