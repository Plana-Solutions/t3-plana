import type { ListOptions, R2Object } from "alchemy/Workers/Workerd/R2";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const ARCHIVE_PREFIX = "executor-";
const ARCHIVE_SUFFIX = ".tar.zst.age";
export const BACKUP_MAX_AGE_MS = 26 * 60 * 60 * 1000;

export const HttpsWebhookUrl = Schema.Trim.check(
  Schema.makeFilter((value) => URL.parse(value)?.protocol === "https:", {
    description: "an https:// webhook URL",
  }),
);

export class BackupAlertDeliveryError extends Schema.TaggedError<BackupAlertDeliveryError>()(
  "BackupAlertDeliveryError",
  { reason: Schema.String, status: Schema.optional(Schema.Number) },
) {
  override get message(): string {
    return `Executor backup alert webhook failed: ${this.reason}${this.status === undefined ? "" : ` (HTTP ${this.status})`}`;
  }
}

export type BackupObject = Pick<R2Object, "key" | "size" | "uploaded">;

type BackupListPage = { readonly objects: ReadonlyArray<BackupObject> } & (
  | { readonly truncated: true; readonly cursor: string }
  | { readonly truncated: false }
);

export interface BackupBucket<E, R = never> {
  readonly list: (options: ListOptions) => Effect.Effect<BackupListPage, E, R>;
}

export type BackupCheck =
  | { readonly status: "fresh" | "stale"; readonly newest: BackupObject; readonly ageMs: number }
  | { readonly status: "missing" }
  | { readonly status: "error" };

export const evaluateBackups = (
  objects: ReadonlyArray<BackupObject>,
  nowMs: number,
  previous?: BackupObject,
): BackupCheck => {
  let newest = previous;
  for (const obj of objects) {
    if (
      obj.key.startsWith(ARCHIVE_PREFIX) &&
      obj.key.endsWith(ARCHIVE_SUFFIX) &&
      obj.size > 0 &&
      (!newest || obj.uploaded.getTime() > newest.uploaded.getTime())
    ) {
      newest = obj;
    }
  }
  if (!newest) return { status: "missing" };
  const ageMs = Math.max(0, nowMs - newest.uploaded.getTime());
  return { status: ageMs > BACKUP_MAX_AGE_MS ? "stale" : "fresh", newest, ageMs };
};

const hours = (ms: number) => `${(ms / 3_600_000).toFixed(1)}h`;

const backupAlert = (stage: string, check: BackupCheck) => {
  const prefix = `[${stage}] Executor backup alert`;
  if (check.status === "error") {
    return `${prefix}: could not list the bucket. Check the backup monitor Worker's logs.`;
  }
  if (check.status === "missing") {
    return `${prefix}: no ${ARCHIVE_PREFIX}*${ARCHIVE_SUFFIX} archive in the bucket. Check the ExecutorBackup unit's journal on the server.`;
  }
  return `${prefix}: the newest backup ${check.newest.key} (${check.newest.size} bytes) was uploaded at ${check.newest.uploaded.toISOString()}, ${hours(check.ageMs)} ago (limit ${hours(BACKUP_MAX_AGE_MS)}). Check the ExecutorBackup unit's journal on the server.`;
};

export const checkBackups = Effect.fn("ExecutorBackupMonitor.check")(function* <E, R>(input: {
  readonly bucket: BackupBucket<E, R>;
  readonly stage: string;
  readonly webhookUrl: Redacted.Redacted<string>;
}) {
  const check = yield* Effect.gen(function* () {
    let newest: BackupObject | undefined;
    let cursor: string | undefined;
    while (true) {
      const page = yield* input.bucket.list({
        prefix: ARCHIVE_PREFIX,
        ...(cursor ? { cursor } : {}),
      });
      const result = evaluateBackups(page.objects, yield* Clock.currentTimeMillis, newest);
      if (!page.truncated) return result;
      newest = "newest" in result ? result.newest : undefined;
      cursor = page.cursor;
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logError("Could not list the executor backup bucket", error).pipe(
        Effect.as<BackupCheck>({ status: "error" }),
      ),
    ),
  );
  if (check.status === "fresh") {
    yield* Effect.logInfo(`Executor backup ${check.newest.key} is ${hours(check.ageMs)} old`);
    return check;
  }
  const message = backupAlert(input.stage, check);
  yield* Effect.logError(message);
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.filterStatusOk,
    HttpClient.retryTransient({ schedule: Schedule.exponential("500 millis"), times: 2 }),
  );
  yield* client.execute(
    HttpClientRequest.post(Redacted.value(input.webhookUrl).trim()).pipe(
      HttpClientRequest.bodyJsonUnsafe({ text: message, content: message }),
    ),
  );
  return check;
});
