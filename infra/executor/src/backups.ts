import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { protect } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import { executorName } from "./origin.ts";

const BACKUP_SECONDS = 30 * 86_400;

// Nightly encrypted copy of the data disk. Production refuses replacement or deletion.
export const ExecutorBackups = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  return yield* Cloudflare.R2.Bucket("ExecutorBackups", {
    name: `${executorName(stage)}-backups`,
    jurisdiction: "eu",
    lifecycleRules: [
      {
        id: "expire",
        deleteObjectsTransition: { condition: { type: "Age", maxAge: BACKUP_SECONDS } },
      },
    ],
    // Prevents a compromised upload token from deleting or overwriting recent backups.
    locks:
      stage === "prod"
        ? [
            {
              id: "retain",
              enabled: true,
              condition: { type: "Age", maxAgeSeconds: BACKUP_SECONDS },
            },
          ]
        : [],
  }).pipe(protect(stage === "prod"));
});
