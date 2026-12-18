import * as Daytona from "@alchemy.run/daytona";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

import { SANDBOX_IMAGE_REGION, planaSandboxImageBuildArgs } from "./sandboxBlueprint.ts";
import { isDurableStage } from "./stagePolicy.ts";

/**
 * The image every new sandbox boots from. Its context holds `t3` from this checkout: run
 * `scripts/pack-sandbox-t3.ts` first. Durable stages retain images because Daytona cannot delete
 * one in use; preview stages destroy them after PreviewSandboxSweep clears preview sandboxes.
 */
export const PlanaSandboxImage = Daytona.Image("PlanaSandboxImage", {
  context: `${import.meta.dirname}/../sandbox-image`,
  build: { args: planaSandboxImageBuildArgs() },
  regionId: SANDBOX_IMAGE_REGION,
}).pipe(RemovalPolicy.retain(Effect.map(Alchemy.Stack, ({ stage }) => isDurableStage(stage))));
