import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const ARCHIVE_PREFIX = "executor-";
const ARCHIVE_SUFFIX = ".tar.zst.age";
export const BACKUP_MAX_AGE_MS = 26 * 60 * 60 * 1000;
export const MAX_CAPTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
// A directory-only tar.zst.age archive is ~541 bytes; require at least 1 KiB so empty-volume
// archives cannot suppress stale-backup alerts.
export const BACKUP_MIN_ARCHIVE_BYTES = 1024;

export const HttpsWebhookUrl = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.makeFilter(
    (value) => {
      try {
        return new URL(value).protocol === "https:";
      } catch {
        return false;
      }
    },
    { description: "an https:// webhook URL" },
  ),
);

export class BackupAlertDeliveryError extends Schema.TaggedError<BackupAlertDeliveryError>()(
  "BackupAlertDeliveryError",
  { reason: Schema.String, status: Schema.optional(Schema.Number) },
) {
  override get message(): string {
    return `Executor backup alert webhook failed: ${this.reason}${this.status === undefined ? "" : ` (HTTP ${this.status})`}`;
  }
}

export interface BackupObject {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
}

export type BackupListPage =
  | {
      readonly objects: ReadonlyArray<BackupObject>;
      readonly truncated: true;
      readonly cursor: string;
    }
  | {
      readonly objects: ReadonlyArray<BackupObject>;
      readonly truncated: false;
      readonly cursor?: undefined;
    };

export interface BackupBucket<E, R = never> {
  readonly list: (options: {
    readonly prefix: string;
    readonly cursor?: string;
  }) => Effect.Effect<BackupListPage, E, R>;
}

export type BackupCheck =
  | { readonly status: "fresh" | "stale"; readonly newest: BackupObject; readonly ageMs: number }
  | { readonly status: "missing" }
  | { readonly status: "error" };

const ARCHIVE_KEY_PATTERN =
  /^executor-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.tar\.zst\.age$/u;

const parseArchiveCapturedAtMs = (key: string): number | undefined => {
  const match = ARCHIVE_KEY_PATTERN.exec(key);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = DateTime.toPartsUtc(DateTime.makeUnsafe(ms));
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute ||
    check.second !== second
  ) {
    return undefined;
  }
  return ms;
};

export const evaluateBackups = (
  objects: ReadonlyArray<BackupObject>,
  nowMs: number,
): BackupCheck => {
  let newest: BackupObject | undefined;
  let newestCapturedMs = -Infinity;
  for (const obj of objects) {
    if (obj.size < BACKUP_MIN_ARCHIVE_BYTES) continue;
    const parsedMs = parseArchiveCapturedAtMs(obj.key);
    if (parsedMs === undefined) continue;
    const uploadedMs = obj.uploaded.getTime();
    if (!Number.isFinite(uploadedMs)) continue;
    // Reject archives whose capture timestamp is ahead of R2's upload timestamp beyond small
    // clock skew so a forward-skewed host clock or future-dated key cannot mask a stale backup.
    if (parsedMs > uploadedMs + MAX_CAPTURE_CLOCK_SKEW_MS) continue;
    const effectiveMs = Math.min(parsedMs, uploadedMs);
    if (effectiveMs > newestCapturedMs) {
      newest = obj;
      newestCapturedMs = effectiveMs;
    }
  }
  if (!newest) return { status: "missing" };
  const ageMs = Math.max(0, nowMs - newestCapturedMs);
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
    const objects: Array<BackupObject> = [];
    let cursor: string | undefined;
    do {
      const page = yield* input.bucket.list({
        prefix: ARCHIVE_PREFIX,
        ...(cursor ? { cursor } : {}),
      });
      objects.push(...page.objects);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    return evaluateBackups(objects, yield* Clock.currentTimeMillis);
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
  yield* client
    .execute(
      HttpClientRequest.post(Redacted.value(input.webhookUrl).trim()).pipe(
        HttpClientRequest.bodyJsonUnsafe({ text: message, content: message }),
      ),
    )
    .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
  return check;
});
