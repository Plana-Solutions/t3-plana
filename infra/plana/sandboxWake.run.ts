// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Daytona from "@alchemy.run/daytona";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SandboxWakeWorker } from "./src/daytonaWake.ts";
import { PreviewSandboxSweep, PreviewSandboxSweepProvider } from "./src/previewSandboxSweep.ts";
import { PlanaSandboxBackups } from "./src/sandboxBackup.ts";
import { PlanaSandboxImage } from "./src/sandboxImage.ts";
import * as SandboxWake from "./src/sandboxWake.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";
import { assertValidStageName, isEphemeralPreviewStage } from "./src/stagePolicy.ts";

// Separate from PlanaPolicy so the relay can wake sandboxes without deploying the policy service.
export default Alchemy.Stack(
  "PlanaSandboxWake",
  {
    providers: Layer.mergeAll(
      Daytona.providers().pipe(Layer.provideMerge(Cloudflare.providers())),
      PreviewSandboxSweepProvider(),
    ),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/sandbox-wake"),
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    assertValidStageName(stage);
    const image = yield* PlanaSandboxImage;
    const backups = yield* PlanaSandboxBackups;
    const worker = yield* SandboxWakeWorker;
    if (isEphemeralPreviewStage(stage)) {
      // Depends on worker + image so destroy sweeps preview sandboxes before removing the image.
      yield* PreviewSandboxSweep("PreviewSandboxSweep", {
        stage,
        workerName: worker.workerName,
        imageName: image.name,
      });
    }
    return {
      workerName: worker.workerName,
      imageName: image.name,
      backupBucket: backups.bucketName,
    };
  }).pipe(Effect.provide(SandboxWake.layer)),
);
