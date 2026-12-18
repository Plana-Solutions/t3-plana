import * as Daytona from "@alchemy.run/daytona";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

import { SANDBOX_IMAGE_REGION, planaSandboxImageBuildArgs } from "./sandboxBlueprint.ts";

const resolveSandboxImageContext = () =>
  process.env.PLANA_SANDBOX_IMAGE_CONTEXT || `${import.meta.dirname}/../sandbox-image`;

/**
 * The image every new sandbox boots from. Its context holds `t3` from this checkout: run
 * `scripts/pack-sandbox-t3.ts` first. Always retain images during replace so a running sandbox
 * does not block updates; preview teardown sweeps stage-owned images after deleting sandboxes.
 */
export const PlanaSandboxImage = Daytona.Image("PlanaSandboxImage", {
  context: Effect.sync(resolveSandboxImageContext),
  build: { args: planaSandboxImageBuildArgs() },
  regionId: SANDBOX_IMAGE_REGION,
}).pipe(RemovalPolicy.retain());
