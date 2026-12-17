import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const nonEmptyStringConfig = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value) => value.trim().length > 0)),
  );

export const nonEmptyRedactedConfig = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map(Option.filter((value) => Redacted.value(value).trim().length > 0)),
  );

const decodeExecutorConnections = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NonEmptyString)),
);

export const loadExecutorConnections = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String("PLANA_EXECUTOR_CONNECTIONS"));
  if (Option.isNone(raw)) return undefined;
  const decoded = decodeExecutorConnections(raw.value);
  if (Exit.isFailure(decoded)) {
    return yield* Effect.die(
      "PLANA_EXECUTOR_CONNECTIONS must map organization IDs to scoped connection IDs",
    );
  }
  const ids = Object.values(decoded.value);
  if (ids.some((id) => id.trim() !== id) || new Set(ids).size !== ids.length) {
    return yield* Effect.die(
      "Each organization needs a distinct Executor connection ID without surrounding whitespace",
    );
  }
  return decoded.value;
});
