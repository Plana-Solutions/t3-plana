// @effect-diagnostics nodeBuiltinImport:off - Node SQLite runs the Worker migrations in memory.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { constant } from "effect/Function";
import * as Layer from "effect/Layer";
import * as ScopedCache from "effect/ScopedCache";

import * as OrgPolicyObject from "./orgPolicyObject.ts";
import { PolicyStorage, layer as policyLayer } from "./service.ts";

export const testRuntime = Alchemy.RuntimeContext.of({
  Type: "worker",
  id: "org-policy-test",
  env: {},
  get: constant(Effect.undefined),
  set: Effect.succeed,
});

export const makeInMemoryOrgPolicyStorage = Effect.gen(function* () {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
    (db) => Effect.sync(() => db.close()),
  );
  db.exec(
    NodeFS.readFileSync(
      new URL("../org-policy-migrations/0001_tables.sql", import.meta.url),
      "utf8",
    ),
  );
  const state = {
    storage: {
      sql: {
        exec: (query: string, ...bindings: NodeSqlite.SQLInputValue[]) =>
          Effect.sync(() => {
            const rows = db.prepare(query).all(...bindings);
            return { toArray: () => Effect.succeed(rows) };
          }),
      },
      transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => db.exec("BEGIN")),
          () => effect,
          (_, exit) => Effect.sync(() => db.exec(Exit.isSuccess(exit) ? "COMMIT" : "ROLLBACK")),
        ),
    },
  } as unknown as Cloudflare.DurableObjectState["Service"];

  return { db, makeHandler: OrgPolicyObject.makeOrgPolicyHandler(state) };
});

const storage = Layer.effect(
  PolicyStorage,
  Effect.gen(function* () {
    const objects = yield* ScopedCache.make({
      capacity: Infinity,
      lookup: (_orgId: string) =>
        makeInMemoryOrgPolicyStorage.pipe(Effect.flatMap(({ makeHandler }) => makeHandler)),
    });
    const forOrg = (orgId: string) => ScopedCache.get(objects, orgId);
    const run = Effect.provideService(Alchemy.RuntimeContext, testRuntime);
    return PolicyStorage.of({
      getPolicy: Effect.fnUntraced(function* (orgId, scoped) {
        const object = yield* forOrg(orgId);
        return scoped
          ? yield* object.getScopedPolicy(orgId, "dev")
          : { policy: yield* object.getPolicy(), runtime: null };
      }, run),
      writePolicyAndAudit: Effect.fnUntraced(function* (input) {
        return yield* (yield* forOrg(input.orgId)).writePolicyAndAudit(input);
      }, run),
      listAuditLog: Effect.fnUntraced(function* (orgId, limit) {
        return yield* (yield* forOrg(orgId)).listAuditLog(limit);
      }, run),
    });
  }),
);
export const policyTestLayer = policyLayer.pipe(Layer.provideMerge(storage));
