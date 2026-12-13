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
import { PlanaSandboxBackups } from "./sandboxBackup.ts";
import { makeDeleteBackup } from "./sandboxBackupDeletion.ts";
import { PlanaSandboxImage } from "./sandboxImage.ts";

// The sandbox runs as root; Claude Code allows full-access mode there only with IS_SANDBOX set.
const SANDBOX_ENV_NAMES = ["T3CODE_HOSTED_APP_URL", "IS_SANDBOX"] as const;

const readProvisioningConfig = Effect.fn("SandboxWake.readProvisioningConfig")(function* () {
  const { stage } = yield* Alchemy.Stack;
  const mode = Option.getOrElse(
    yield* Config.option(
      Config.schema(Schema.Literals(["on", "off"]), "PLANA_SANDBOX_PROVISIONING"),
    ),
    () => "off" as const,
  );
  if (mode !== "on") return undefined;

  const relayUrl = yield* Config.option(Config.NonEmptyString("T3CODE_RELAY_URL"));
  if (Option.isNone(relayUrl)) {
    return yield* Effect.die(
      "PLANA_SANDBOX_PROVISIONING is on, so set T3CODE_RELAY_URL (the relay URL new sandboxes link to)",
    );
  }
  const backupKey = Option.filter(
    yield* Config.option(Config.Redacted("PLANA_SANDBOX_BACKUP_KEY")),
    (v) => Redacted.value(v).trim().length > 0,
  );
  if (Option.isNone(backupKey)) {
    yield* Effect.logWarning(
      "PLANA_SANDBOX_BACKUP_KEY is not set, so new sandboxes are not backed up",
    );
  }
  const nonEmpty = (name: string) =>
    Config.option(Config.String(name)).pipe(Effect.map(Option.filter((v) => v.trim().length > 0)));
  const explicitBackupUrl = yield* nonEmpty("PLANA_BACKUP_CREDENTIALS_URL");
  const policyUrl = yield* nonEmpty("PLANA_POLICY_URL");
  // Resolve credentials URL from config to avoid a circular Alchemy Worker.ref back to PlanaPolicy.
  const backupCredentialsUrl = Option.isSome(explicitBackupUrl)
    ? explicitBackupUrl.value.trim()
    : `${Option.getOrElse(policyUrl, () => "https://policy.planasolutions.ai")
        .trim()
        .replace(/\/+$/, "")}/v1/sandbox-backup-credentials`;

  if (
    stage === "dev" &&
    (Option.isNone(backupKey) ||
      new URL(backupCredentialsUrl).origin !==
        "https://plana-policy-api-dev.plana-marketing-site.workers.dev" ||
      relayUrl.value !== "https://relay-dev.planasolutions.ai")
  ) {
    return yield* Effect.die("Hosted dev requires the dev backup key, dev Policy and dev Relay.");
  }
  const env: Record<string, string> = {
    T3CODE_ENVIRONMENT_LABEL: "Plana",
    // Sandboxes fetch org policy through the relay's GET /v1/host/policy using their existing
    // relay credential, so org switches and secret rotations apply live without frozen env vars.
    T3CODE_RELAY_POLICY: "1",
  };
  for (const name of SANDBOX_ENV_NAMES) {
    const value = yield* Config.option(Config.Redacted(name));
    if (Option.isSome(value)) env[name] = Redacted.value(value.value);
  }
  return {
    relayUrl: relayUrl.value,
    env,
    development: stage === "dev",
    requireBackup: stage === "prod",
    ...(Option.isSome(backupKey)
      ? {
          backup: {
            key: backupKey.value,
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
    const apiKey = yield* Config.schema(
      Schema.RedactedFromValue(Schema.NonEmptyString),
      "DAYTONA_SANDBOX_WAKE_API_KEY",
    );
    const client = yield* Daytona.CreateSandbox(PlanaSandboxImage, { apiKey });
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(PlanaSandboxBackups);
    const handlers = makeDaytonaWakeHandlers({
      client,
      runtimeContext,
      deleteBackup: makeDeleteBackup(bucket),
      provisioning: yield* readProvisioningConfig(),
    });
    return makeSandboxWakeHttpEffect.pipe(Effect.provide(handlers));
  }).pipe(Effect.provide([Daytona.CreateSandboxHttp, Cloudflare.R2.ReadWriteBucketBinding])),
);

export default layer;
