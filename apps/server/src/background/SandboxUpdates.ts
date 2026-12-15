import { ServerSelfUpdateError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import { RunAdmission, unsettledRunStatuses } from "../orchestration-v2/EventStore.ts";
import { forkParked } from "../serverActivation.ts";

// Launcher and preflight messages may contain paths or subprocess output.
function deferredReason({ cause, reason }: ServerSelfUpdateError) {
  if (Predicate.isTagged(cause, "CliUpdateError")) return "release feed unavailable";
  if (Predicate.isTagged(cause, "ManagedPolicyFileError")) return "policy refresh failed";
  if (Predicate.isTagged(cause, "PinnedRuntimePreflightBlockedError")) return "preflight blocked";
  if (Predicate.isTagged(cause, "PinnedRuntimeInstallError"))
    return "step" in cause && typeof cause.step === "string" && cause.step.includes("preflight")
      ? "preflight failed"
      : "runtime installation failed";
  if (Predicate.isTagged(cause, "ServiceLauncherRejectedError")) return "launcher rejected update";
  if (Predicate.isTagged(cause, "ServiceLauncherClientError")) return "launcher unavailable";
  if (reason === "The sandbox update policy changed.") return "policy changed";
  if (reason === "Cannot reserve idle sandbox.") return "idle reservation failed";
  return "sandbox check failed";
}

export const check = Effect.fn("SandboxUpdates.check")(function* (
  checkSandbox: ServerSelfUpdate.ServerSelfUpdate["Service"]["checkSandbox"],
) {
  const admission = yield* RunAdmission;
  if (!admission || admission.closed) return;
  const sql = yield* SqlClient.SqlClient;
  const busy = sql<{ readonly active: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ${sql.in(unsettledRunStatuses)}
      ) AS active
    `.pipe(
    Effect.map((rows) => rows[0]?.active === 1),
    Effect.mapError(
      (cause) => new ServerSelfUpdateError({ reason: "Cannot check active runs.", cause }),
    ),
  );
  // EventStore admits runs inside this same SQLite transaction boundary. Never hold it over IPC.
  const reserve = sql
    .withTransaction(
      Effect.gen(function* () {
        if (yield* busy)
          return yield* new ServerSelfUpdateError({ reason: "Sandbox became busy." });
        admission.closed = true;
      }),
    )
    .pipe(
      Effect.mapError((cause) =>
        cause._tag === "ServerSelfUpdateError"
          ? cause
          : new ServerSelfUpdateError({ reason: "Cannot reserve idle sandbox.", cause }),
      ),
    );
  yield* Effect.gen(function* () {
    if (yield* busy) return;
    yield* checkSandbox(reserve);
  }).pipe(
    Effect.catch((error) => {
      // A lost IPC reply does not cancel the launcher’s durable selection.
      if (!Predicate.isTagged(error.cause, "ServiceLauncherClientError")) admission.closed = false;
      if (error.reason === "Sandbox became busy.") return Effect.void;
      return Effect.logWarning("Sandbox update deferred until the next wake.", {
        reason: deferredReason(error),
      });
    }),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!(yield* RunAdmission)) return;
    const updater = yield* ServerSelfUpdate.ServerSelfUpdate;
    const runtime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
    yield* forkParked(
      Stream.concat(Stream.succeed(undefined), runtime.hostWoke).pipe(
        Stream.runForEach(() => check(updater.checkSandbox)),
      ),
    );
  }),
);
