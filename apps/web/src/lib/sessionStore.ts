import * as Effect from "effect/Effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type * as Schema from "effect/Schema";

// Accessing sessionStorage itself can throw in sandboxed or privacy-restricted tabs.
const storage = Effect.runSync(
  Effect.service(KeyValueStore.KeyValueStore).pipe(
    Effect.provide(KeyValueStore.layerStorage(() => window.sessionStorage)),
    Effect.catchCause(() => Effect.undefined),
  ),
);

export function sessionStore<S extends Schema.Constraint>(prefix: string, schema: S) {
  return storage && KeyValueStore.toSchemaStore(KeyValueStore.prefix(storage, prefix), schema);
}
