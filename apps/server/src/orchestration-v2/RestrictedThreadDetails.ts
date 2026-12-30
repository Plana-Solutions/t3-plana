import { AuthOrchestrationInspectScope } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export const restrictedThreadDetails = Effect.gen(function* () {
  for (const key of [
    "T3CODE_RESTRICT_THREAD_DETAILS",
    "PLANA_PROJECT_FILES_URL",
    "PLANA_PROJECT_FILES_TOKEN",
    "PLANA_BACKUP_CREDENTIALS_URL",
    "PLANA_BACKUP_TOKEN",
  ]) {
    if (Option.isSome(yield* Config.option(Config.String(key)))) return true;
  }
  return false;
}).pipe(Effect.orDie);

export const HasActiveInspector = Context.Reference<Effect.Effect<boolean>>(
  "t3/orchestration/HasActiveInspector",
  { defaultValue: () => Effect.succeed(false) },
);

export const activeInspector = Effect.fn("ThreadVisibility.activeInspector")(
  function* (auth: EnvironmentAuth.EnvironmentAuth["Service"]) {
    const sessions = yield* auth.listSessions();
    const now = yield* Clock.currentTimeMillis;
    return sessions.some(
      (session) =>
        session.expiresAt.epochMilliseconds > now &&
        session.scopes.includes(AuthOrchestrationInspectScope),
    );
  },
  Effect.orElseSucceed(() => false),
);
