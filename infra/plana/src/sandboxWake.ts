// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Daytona from "@alchemy.run/daytona";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  SandboxWakeWorker,
  makeDaytonaWakeHandlers,
  makeSandboxWakeHttpEffect,
} from "./daytonaWake.ts";
import { PlanaSandboxBackups, sandboxBackupCredentialsUrl } from "./sandboxBackup.ts";
import { makeDeleteBackup } from "./sandboxBackupDeletion.ts";
import { PlanaSandboxImage } from "./sandboxImage.ts";
import { isEphemeralPreviewStage } from "./stagePolicy.ts";

// The sandbox runs as root; Claude Code allows full-access mode there only with IS_SANDBOX set.
const SANDBOX_ENV_NAMES = ["T3CODE_HOSTED_APP_URL", "IS_SANDBOX"] as const;

const readProvisioningConfig = Effect.fn("SandboxWake.readProvisioningConfig")(function* () {
  const { stage } = yield* Alchemy.Stack;
  const isPreview = isEphemeralPreviewStage(stage);
  const mode = Option.getOrElse(
    yield* Config.option(
      Config.schema(Schema.Literals(["on", "off"]), "PLANA_SANDBOX_PROVISIONING"),
    ),
    () => "off" as const,
  );
  if (mode !== "on") return undefined;

  // Ephemeral preview stages must never inherit dev's T3CODE_RELAY_URL and link sandboxes into dev.
  const relayUrl = isPreview
    ? yield* Config.option(Config.NonEmptyString("T3CODE_PREVIEW_RELAY_URL"))
    : yield* Config.option(Config.NonEmptyString("T3CODE_RELAY_URL"));
  if (Option.isNone(relayUrl)) {
    if (isPreview) return undefined;
    return yield* Effect.die(
      "PLANA_SANDBOX_PROVISIONING is on, so set T3CODE_RELAY_URL (the relay URL new sandboxes link to)",
    );
  }
  if (isPreview && !relayUrl.value.includes(stage)) {
    return yield* Effect.die(
      `T3CODE_PREVIEW_RELAY_URL must target preview stage '${stage}' (got '${relayUrl.value}')`,
    );
  }
  // Ephemeral preview stages must never inherit dev's backup signing key or bind the master preview key.
  const backupKey = Option.filter(
    yield* Config.option(
      Config.Redacted(
        isPreview ? "PLANA_PREVIEW_STAGE_SANDBOX_BACKUP_KEY" : "PLANA_SANDBOX_BACKUP_KEY",
      ),
    ),
    (v) => Redacted.value(v).trim().length > 0,
  );
  if (Option.isNone(backupKey)) {
    yield* Effect.logWarning(
      "PLANA_SANDBOX_BACKUP_KEY is not set, so new sandboxes are not backed up",
    );
  }
  const backupCredentialsUrl = yield* sandboxBackupCredentialsUrl(stage);
  const backupTokenFormat = Option.getOrElse(
    yield* Config.option(Config.schema(Schema.Literals(["v1", "v2"]), "PLANA_BACKUP_TOKEN_FORMAT")),
    () => "v1" as const,
  );

  const env: Record<string, string> = {
    T3CODE_ENVIRONMENT_LABEL: "Plana",
    // Sandboxes fetch org policy through the relay's GET /v1/host/policy using their existing
    // relay credential, so org switches and secret rotations apply live without frozen env vars.
    T3CODE_RELAY_POLICY: "1",
  };
  const envNames = isPreview ? (["IS_SANDBOX"] as const) : SANDBOX_ENV_NAMES;
  for (const name of envNames) {
    const value = yield* Config.option(Config.Redacted(name));
    if (Option.isSome(value)) env[name] = Redacted.value(value.value);
  }
  if (isPreview) {
    const previewHostedUrl = yield* Config.option(Config.Redacted("T3CODE_PREVIEW_HOSTED_APP_URL"));
    if (Option.isSome(previewHostedUrl)) {
      env.T3CODE_HOSTED_APP_URL = Redacted.value(previewHostedUrl.value);
    }
  }
  return {
    relayUrl: relayUrl.value,
    env,
    requireBackup: stage === "prod",
    ...(Option.isSome(backupKey)
      ? {
          backup: {
            key: backupKey.value,
            tokenFormat: backupTokenFormat,
            getCredentialsUrl: Effect.succeed<string | undefined>(backupCredentialsUrl),
          },
        }
      : {}),
  };
});

export const layer = SandboxWakeWorker.make(
  {
    main: import.meta.filename,
    compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
    workersDev: false,
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const isPreview = isEphemeralPreviewStage(stage);
    const previewPrefix = isPreview ? `${stage}-` : undefined;
    // Ephemeral preview Workers use a dedicated preview runtime key separate from dev and from the
    // deploy-only cleanup credential (`DAYTONA_PREVIEW_CLEANUP_API_KEY`).
    const apiKey = yield* Config.schema(
      Schema.RedactedFromValue(Schema.NonEmptyString),
      isPreview ? "DAYTONA_PREVIEW_SANDBOX_WAKE_API_KEY" : "DAYTONA_SANDBOX_WAKE_API_KEY",
    );
    const client = yield* Daytona.CreateSandbox(PlanaSandboxImage, {
      apiKey,
      ...(previewPrefix ? { prefix: previewPrefix } : {}),
    });
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* PlanaSandboxBackups);
    const handlers = makeDaytonaWakeHandlers({
      client,
      runtimeContext,
      deleteBackup: makeDeleteBackup(bucket),
      ...(previewPrefix ? { sandboxNamePrefix: previewPrefix } : {}),
      provisioning: yield* readProvisioningConfig(),
    });
    return makeSandboxWakeHttpEffect.pipe(Effect.provide(handlers));
  }).pipe(Effect.provide([Daytona.CreateSandboxHttp, Cloudflare.R2.ReadWriteBucketBinding])),
);

export default layer;
