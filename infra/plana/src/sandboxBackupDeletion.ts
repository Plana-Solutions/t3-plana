import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const R2_OP_TIMEOUT = Duration.seconds(10);
// Leave room inside the relay's 45s delete RPC deadline for Daytona search/deletion.
const BACKUP_DELETE_TOTAL_TIMEOUT = Duration.seconds(30);
const MAX_DELETE_PAGES = 20;

export class SandboxBackupDeletionError extends Schema.TaggedError<SandboxBackupDeletionError>()(
  "SandboxBackupDeletionError",
  { message: Schema.String },
) {}

const withTimeout = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  duration: Duration.Input,
  message: string,
) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration,
      orElse: () => Effect.fail(new SandboxBackupDeletionError({ message })),
    }),
  );

export const makeDeleteBackup = (
  bucket: Pick<Cloudflare.R2.ReadWriteBucketClient, "list" | "delete">,
) =>
  Effect.fn("SandboxBackup.delete")(function* (environmentId: EnvironmentId) {
    yield* withTimeout(
      Effect.gen(function* () {
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = yield* withTimeout(
            bucket.list({
              prefix: `${environmentId}/`,
              limit: 1000,
              ...(cursor === undefined ? {} : { cursor }),
            }),
            R2_OP_TIMEOUT,
            "Timed out listing sandbox backups in R2",
          );
          if (page.objects.length > 0) {
            yield* withTimeout(
              bucket.delete(page.objects.map((o) => o.key)),
              R2_OP_TIMEOUT,
              "Timed out deleting sandbox backups in R2",
            );
          }
          cursor = page.truncated ? page.cursor : undefined;
          pages += 1;
        } while (cursor !== undefined && pages < MAX_DELETE_PAGES);
        if (cursor !== undefined) {
          return yield* new SandboxBackupDeletionError({
            message: `Sandbox backup deletion exceeded ${MAX_DELETE_PAGES} pages; retry required`,
          });
        }
      }),
      BACKUP_DELETE_TOTAL_TIMEOUT,
      "Timed out deleting sandbox backups in R2; retry required",
    );
  });
