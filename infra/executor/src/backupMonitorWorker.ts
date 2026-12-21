// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy Worker bindings expose framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { HttpsWebhookUrl, checkBackups } from "./backupMonitor.ts";
import { ExecutorBackups } from "./backups.ts";
import { executorName } from "./origin.ts";

export class BackupMonitor extends Cloudflare.Worker<BackupMonitor, {}>()(
  "ExecutorBackupMonitor",
) {}

export default BackupMonitor.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => ({
      name: `${executorName(stage)}-backup-monitor`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      workersDev: false,
    })),
  ),
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const bucket = yield* Cloudflare.R2.ReadBucket(yield* ExecutorBackups);
    const httpClient = yield* HttpClient.HttpClient;
    const webhookUrl = yield* Config.schema(
      Schema.RedactedFromValue(HttpsWebhookUrl),
      "EXECUTOR_BACKUP_ALERT_WEBHOOK_URL",
    );
    // 06:00 UTC, four hours after the nightly backup.
    yield* Cloudflare.Workers.cron("0 6 * * *", () =>
      checkBackups({ bucket, stage, webhookUrl }).pipe(
        // Log only the reason tag and status so the webhook URL stays redacted.
        Effect.catchTags({
          HttpClientError: (error) =>
            Effect.logError("Executor backup alert webhook failed", {
              reason: error.reason._tag,
              status: error.response?.status,
            }),
        }),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
    );
    return {};
  }).pipe(
    Effect.provide([
      Cloudflare.R2.ReadBucketBinding,
      Cloudflare.Workers.CronEventSourceLive,
      FetchHttpClient.layer,
    ]),
  ),
);
