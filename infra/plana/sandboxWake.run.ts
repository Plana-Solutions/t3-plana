// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DaytonaV2 from "@alchemy.run/daytona-v2";
import * as Infisical from "@alchemy.run/infisical";
import { SandboxWakeWorker } from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import * as Alchemy from "alchemy";
import * as Secrets from "alchemy/Secrets";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as SandboxWake from "./src/sandboxWake.ts";

/**
 * The secret holding the Daytona API key this stack deploys with. It must belong to the wake
 * worker's Daytona project and have `read:secrets`, `write:secrets` and `delete:secrets`.
 */
const DAYTONA_DEPLOY_API_KEY = "DAYTONA_DEPLOY_API_KEY";

// An explicit key instead of a Daytona user session or Alchemy profile, so CI can deploy.
const daytonaProviders = DaytonaV2.bareProviders().pipe(
  Layer.provideMerge(
    Layer.unwrap(
      Effect.map(Config.Redacted(DAYTONA_DEPLOY_API_KEY), (apiKey) =>
        DaytonaV2.fromApiKey({ apiKey }),
      ),
    ),
  ),
  Layer.provideMerge(FetchHttpClient.layer),
  Layer.orDie,
);

// Separate from PlanaPolicy so the relay can wake sandboxes without deploying the policy service.
export default Alchemy.Stack(
  "PlanaSandboxWake",
  {
    providers: daytonaProviders.pipe(Layer.provideMerge(Cloudflare.providers())),
    state: Cloudflare.state(),
    secrets: [
      Infisical.Secrets(({ stage }) => ({
        project: "plana-policy-d-yib",
        environment: stage === "prod" ? "prod" : stage === "staging" ? "staging" : "dev",
        path: "/sandbox-wake",
      })),
      Secrets.DotEnv(),
    ],
  },
  Effect.gen(function* () {
    // Daytona injects the real key only on requests to api.anthropic.com; sandboxes hold a placeholder.
    yield* DaytonaV2.Secret("AnthropicApiKey", {
      name: SandboxWake.ANTHROPIC_SECRET_NAME,
      value: yield* Config.Redacted("ANTHROPIC_API_KEY"),
      allowedDomains: ["api.anthropic.com"],
      description: "Shared Claude key for Plana sandboxes",
    });
    const worker = yield* SandboxWakeWorker;
    return { workerName: worker.workerName };
  }).pipe(Effect.provide(SandboxWake.layer)),
);
