import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

/** Missing or blank reads as None; the value comes back trimmed. */
export const optionalNonEmptyString = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Config.map(Option.flatMap((value) => Option.liftPredicate(value.trim(), Boolean))),
  );

/** Missing or blank reads as None. */
export const optionalNonEmptyRedacted = (name: string) =>
  Config.Redacted(name).pipe(
    Config.option,
    Config.map(Option.filter((value) => Redacted.value(value).trim().length > 0)),
  );
