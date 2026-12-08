import { AwsClient } from "aws4fetch";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export class ArchiveStoreError extends Schema.TaggedError<ArchiveStoreError>()(
  "ArchiveStoreError",
  {
    operation: Schema.String,
    key: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Archive ${this.operation} of '${this.key}' failed${this.detail ? `: ${this.detail}` : ""}`;
  }
}

/** One environment's prefix in an S3-compatible bucket (R2). */
export interface ArchiveStore {
  readonly put: (key: string, body: Uint8Array) => Effect.Effect<void, ArchiveStoreError>;
  /** `undefined` when the object does not exist. */
  readonly get: (key: string) => Effect.Effect<Uint8Array | undefined, ArchiveStoreError>;
  readonly remove: (key: string) => Effect.Effect<void, ArchiveStoreError>;
}

const ArchiveStoreConfig = Config.all({
  endpoint: Config.NonEmptyString("T3CODE_ARCHIVE_S3_ENDPOINT"),
  bucket: Config.NonEmptyString("T3CODE_ARCHIVE_S3_BUCKET"),
  accessKeyId: Config.NonEmptyString("T3CODE_ARCHIVE_S3_ACCESS_KEY_ID"),
  secretAccessKey: Config.Redacted("T3CODE_ARCHIVE_S3_SECRET_ACCESS_KEY"),
  prefix: Config.NonEmptyString("T3CODE_ARCHIVE_PREFIX"),
});

const makeStore = (config: {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: Redacted.Redacted<string>;
  readonly prefix: string;
}): ArchiveStore => {
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: Redacted.value(config.secretAccessKey),
    service: "s3",
    region: "auto",
  });
  const base = `${config.endpoint.replace(/\/+$/u, "")}/${encodeURIComponent(config.bucket)}`;
  const urlFor = (key: string) =>
    `${base}/${`${config.prefix}/${key}`.split("/").map(encodeURIComponent).join("/")}`;
  const request = (operation: string, key: string, init: RequestInit) =>
    Effect.tryPromise({
      try: () => client.fetch(urlFor(key), init),
      catch: (cause) => new ArchiveStoreError({ operation, key, cause }),
    });
  const fail = (operation: string, key: string, response: Response) =>
    Effect.promise(() => response.text().catch(() => "")).pipe(
      Effect.flatMap((body) =>
        Effect.fail(
          new ArchiveStoreError({
            operation,
            key,
            detail: `HTTP ${response.status} ${body.slice(0, 200)}`,
          }),
        ),
      ),
    );

  return {
    put: Effect.fn("ArchiveStore.put")(function* (key, body) {
      const response = yield* request("put", key, { method: "PUT", body });
      if (!response.ok) return yield* fail("put", key, response);
    }),
    get: Effect.fn("ArchiveStore.get")(function* (key) {
      const response = yield* request("get", key, { method: "GET" });
      if (response.status === 404) return undefined;
      if (!response.ok) return yield* fail("get", key, response);
      return new Uint8Array(
        yield* Effect.tryPromise({
          try: () => response.arrayBuffer(),
          catch: (cause) => new ArchiveStoreError({ operation: "get", key, cause }),
        }),
      );
    }),
    remove: Effect.fn("ArchiveStore.remove")(function* (key) {
      const response = yield* request("delete", key, { method: "DELETE" });
      if (!response.ok && response.status !== 404) return yield* fail("delete", key, response);
    }),
  };
};

/** The environment's archive store, or none when `T3CODE_ARCHIVE_*` is not set. */
export const fromEnv: Effect.Effect<Option.Option<ArchiveStore>> = Config.option(
  ArchiveStoreConfig,
).pipe(
  Effect.map(Option.map(makeStore)),
  Effect.orElseSucceed(() => Option.none()),
);
