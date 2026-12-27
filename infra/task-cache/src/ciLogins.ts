import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { sha256 } from "alchemy/Util/sha256";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const Keys = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeKeys = Schema.decodeEffect(Keys);
const encodeKeys = Schema.encodeEffect(Keys);

// infra/plana/ci.run.ts reads these tokens by id from this stack's prod state.
const ciLogin = Effect.fn("TaskCache.ciLogin")(function* (id: string, binding: string) {
  const { text } = yield* Alchemy.Random(id);
  // mapEffect hashes at deploy time; Output.map would bind the raw token and hash it in the Worker.
  return yield* Output.named(
    text.pipe(
      Output.mapEffect((token) => sha256(Redacted.value(token)).pipe(Effect.map(Redacted.make))),
    ),
    binding,
  );
});

const withLogin = Effect.fn("TaskCache.withLogin")(function* (
  keys: Redacted.Redacted<string>,
  name: string,
  digest: Effect.Effect<Redacted.Redacted<string>>,
) {
  const decoded = yield* decodeKeys(Redacted.value(keys)).pipe(Effect.option);
  // An unreadable map stays unreadable so the Worker still denies every login.
  if (Option.isNone(decoded)) return Redacted.value(keys);
  return yield* encodeKeys({ ...decoded.value, [name]: Redacted.value(yield* digest) }).pipe(
    Effect.orDie,
  );
});

/** The configured key maps plus the stack-owned `ci-depot` writer and `ci-reader` reader. */
export const keys = Effect.gen(function* () {
  const developerKeys = yield* Config.Redacted("DEVELOPER_KEYS");
  const readerKeys = yield* Config.Redacted("READER_KEYS");
  const depot = yield* ciLogin("CiDepotToken", "CI_DEPOT_KEY_DIGEST");
  const reader = yield* ciLogin("CiReaderToken", "CI_READER_KEY_DIGEST");
  return {
    developerKeys: yield* Effect.cached(withLogin(developerKeys, "ci-depot", depot)),
    readerKeys: yield* Effect.cached(withLogin(readerKeys, "ci-reader", reader)),
  };
});
