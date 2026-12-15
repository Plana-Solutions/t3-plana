import { ServerSelfUpdateError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import { RunAdmission } from "../orchestration-v2/EventStore.ts";
import { forkParked } from "../serverActivation.ts";
import { hasActiveRun } from "./KeepAwake.ts";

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

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const admission = yield* RunAdmission;
    if (!admission) return;
    const updater = yield* ServerSelfUpdate.ServerSelfUpdate;
    const runtime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
    const sql = yield* SqlClient.SqlClient;
    const busy = hasActiveRun(sql).pipe(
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
        Effect.mapError(
          (cause) => new ServerSelfUpdateError({ reason: "Cannot reserve idle sandbox.", cause }),
        ),
      );
    const check = Effect.gen(function* () {
      if (admission.closed || (yield* busy)) return;
      yield* updater.checkSandbox(reserve);
    }).pipe(
      Effect.catch((error) => {
        admission.closed = false;
        return Effect.logWarning("Sandbox update deferred until the next wake.", {
          reason: deferredReason(error),
        });
      }),
    );
    yield* forkParked(
      Stream.concat(Stream.succeed(undefined), runtime.hostWoke).pipe(
        Stream.runForEach(() => check),
      ),
    );
  }),
);
