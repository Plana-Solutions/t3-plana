// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as Cloudflare from "@alchemy.run/cloudflare";
import { assert, describe, it } from "@effect/vitest";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as OrgPolicyObject from "./orgPolicyObject.ts";
import { PolicyControlPlane, computePolicyEtag, layer as policyLayer } from "./service.ts";

function makeInMemoryOrgPolicyStorage() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const state = {
    storage: {
      sql: {
        exec: <T = Record<string, unknown>>(query: string, ...bindings: Array<unknown>) =>
          Effect.sync(() => {
            const stmt = db.prepare(query);
            const trimmed = query.trim().toUpperCase();
            const rows =
              trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")
                ? (stmt.all(...(bindings as Array<string | number | null>)) as Array<T>)
                : (() => {
                    stmt.run(...(bindings as Array<string | number | null>));
                    return [] as Array<T>;
                  })();
            return { toArray: () => Effect.succeed(rows) };
          }),
      },
      transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
    },
  } as unknown as Cloudflare.DurableObjectState["Service"];

  const makeHandler = OrgPolicyObject.makeOrgPolicyHandler(state).pipe(
    Effect.provideService(Alchemy.RuntimeContext, {} as never),
  );

  return { db, makeHandler };
}

describe("OrgPolicyObject SQLite storage", () => {
  it.effect("keeps issued prompt labels across restarts without replacing earlier revisions", () =>
    Effect.gen(function* () {
      const { db, makeHandler } = makeInMemoryOrgPolicyStorage();
      try {
        const handler = yield* makeHandler;
        const first = { claudeAgent: "a@1", codex: "" };
        yield* handler.rememberPrompts("one", first);
        yield* handler.rememberPrompts("two", { ...first, claudeAgent: "a@2" });
        assert.deepEqual(yield* (yield* makeHandler).promptVersions(["one", "unknown"]), [
          { revision: "one", ...first },
        ]);
      } finally {
        db.close();
      }
    }).pipe(Effect.provideService(Alchemy.RuntimeContext, {} as never)),
  );
  it.effect(
    "persists policy + audit log atomically, enforces If-Match preconditions, and allows concurrent unconditional PUTs",
    () =>
      Effect.gen(function* () {
        const { db, makeHandler } = makeInMemoryOrgPolicyStorage();
        const handler = yield* makeHandler;

        const fakeObjects = {
          jurisdiction: () => ({
            getByName: () => handler,
          }),
        } as unknown as Effect.Success<typeof OrgPolicyObject.OrgPolicyObject>;

        const layer = policyLayer.pipe(
          Layer.provide(OrgPolicyObject.layerPolicyStorage(fakeObjects, {} as never)),
        );

        try {
          yield* Effect.gen(function* () {
            const plane = yield* PolicyControlPlane;

            // Uninitialized org returns version 0 without writing.
            const initial = yield* plane.getOrgPolicy("org_acme");
            assert.equal(initial.version, 0);
            assert.equal(initial.etag, yield* computePolicyEtag(STARTING_ORG_POLICY));
            assert.deepEqual(yield* plane.listAuditLog("org_acme"), []);

            // If-Match: * fails before first write.
            yield* plane
              .putOrgPolicy({
                orgId: "org_acme",
                actor: "admin",
                expectedEtag: "*",
                document: { schemaVersion: 1, organization: "Acme" },
              })
              .pipe(Effect.flip);

            // First write matching starting ETag succeeds as version 1.
            const v1 = yield* plane.putOrgPolicy({
              orgId: "org_acme",
              actor: "admin-1",
              expectedEtag: initial.etag,
              document: { schemaVersion: 1, organization: "Acme v1" },
            });
            assert.equal(v1.version, 1);

            // Stale ETag fails with 412 conflict.
            yield* plane
              .putOrgPolicy({
                orgId: "org_acme",
                actor: "admin-2",
                expectedEtag: initial.etag,
                document: { schemaVersion: 1, organization: "Acme stale" },
              })
              .pipe(Effect.flip);

            // Unconditional PUT (expectedEtag undefined) always succeeds atomically and increments version.
            const v2 = yield* plane.putOrgPolicy({
              orgId: "org_acme",
              actor: "admin-2",
              document: { schemaVersion: 1, organization: "Acme v2" },
            });
            assert.equal(v2.version, 2);

            const loaded = yield* plane.getOrgPolicy("org_acme");
            assert.equal(loaded.version, 2);
            assert.equal(loaded.document.organization, "Acme v2");

            const audit = yield* plane.listAuditLog("org_acme", 10);
            assert.equal(audit.length, 2);
            assert.equal(audit[0]?.action, "update");
            assert.equal(audit[1]?.action, "create");
          }).pipe(Effect.provide(layer));
        } finally {
          db.close();
        }
      }),
  );
});

it.effect("activates only a newer runtime for the same company outside the editable policy", () =>
  Effect.gen(function* () {
    const { db, makeHandler } = makeInMemoryOrgPolicyStorage();
    try {
      const handler = yield* makeHandler;
      const runtime = {
        orgId: "north",
        stage: "dev",
        version: 2,
        verifiedAt: 123,
        storage: {
          bucket: "north-files",
          account: "acct",
          parent: "parent",
          reader: "reader",
          secret: "R2_0123456789ABCDEF12345678",
        },
        executor: {
          group: "north",
          bot: "bot",
          app: "app",
          slug: "north",
          connection: "conn",
          deployment: "release",
          source: "base",
          commit: "rev",
        },
      } as const;
      const grant = {
        resource: "https://executor-next.planasolutions.ai/mcp?connection=conn",
        clientId: "test",
        clientSecret: null,
        access: "access",
        refresh: "refresh",
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
      assert.isFalse(
        yield* handler.activate(runtime, { ...grant, resource: grant.resource + "2" }),
      );
      assert.isNull(yield* handler.getRuntime());
      db.prepare("INSERT INTO company_runtime (id, version, config) VALUES (1, ?, ?)").run(
        runtime.version,
        JSON.stringify(runtime),
      );
      assert.deepEqual(yield* handler.getRuntime(), { ...runtime, hasWorkspaceGrant: false });
      assert.isTrue(yield* handler.activate(runtime, grant));
      assert.isTrue(yield* handler.activate(runtime, grant));
      assert.isFalse(yield* handler.activate({ ...runtime, verifiedAt: 456 }, grant));
      assert.isFalse(yield* handler.activate({ ...runtime, version: 1 }, grant));
      assert.isFalse(yield* handler.activate({ ...runtime, orgId: "south", version: 3 }, grant));
      assert.isFalse(yield* handler.activate({ ...runtime, stage: "prod", version: 3 }, grant));
      assert.isNull(yield* handler.getPolicy());
      assert.deepEqual(yield* handler.listAuditLog(10), []);
      assert.deepEqual(yield* (yield* makeHandler).getRuntime(), {
        ...runtime,
        hasWorkspaceGrant: true,
      });
      assert.isTrue(yield* handler.activate({ ...runtime, version: 3 }, grant));
      assert.isNull(yield* handler.workspaceAccess("south", runtime.stage));
      assert.isNull(yield* handler.workspaceAccess(runtime.orgId, "prod"));
      assert.deepEqual(yield* (yield* makeHandler).workspaceAccess(runtime.orgId, runtime.stage), {
        resource: grant.resource,
        access: "access",
      });
      const loopbackOrigin = "http://127.0.0.1:4400";
      const loopbackGrant = {
        ...grant,
        resource: `${loopbackOrigin}/mcp?connection=conn`,
      };
      const prodStorage = makeInMemoryOrgPolicyStorage();
      try {
        const prodHandler = yield* prodStorage.makeHandler;
        assert.isFalse(
          yield* prodHandler.activate(
            { ...runtime, stage: "prod", version: 1, nextOrigin: loopbackOrigin },
            loopbackGrant,
          ),
        );
      } finally {
        prodStorage.db.close();
      }
      assert.isTrue(
        yield* handler.activate(
          { ...runtime, stage: "dev", version: 4, nextOrigin: loopbackOrigin },
          loopbackGrant,
        ),
      );
      assert.deepEqual(yield* (yield* makeHandler).workspaceAccess(runtime.orgId, runtime.stage), {
        resource: loopbackGrant.resource,
        access: "access",
      });
    } finally {
      db.close();
    }
  }).pipe(
    Effect.provideService(
      Alchemy.RuntimeContext,
      Alchemy.RuntimeContext.of({
        Type: "worker",
        id: "org-policy-test",
        env: {},
        get: () => Effect.undefined,
        set: (id) => Effect.succeed(id),
      }),
    ),
  ),
);

it("keeps a company assignment intact on a conflicting D1 claim", () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    db.exec(
      NodeFS.readFileSync(new URL("../migrations/0001_onboarding.sql", import.meta.url), "utf8"),
    );
    db.exec(
      NodeFS.readFileSync(
        new URL("../migrations/0003_native_onboarding.sql", import.meta.url),
        "utf8",
      ),
    );
    db.exec("INSERT INTO plana_provisioning(org_id) VALUES ('north'),('south')");
    db.exec(
      NodeFS.readFileSync(new URL("../migrations/0004_reporting.sql", import.meta.url), "utf8"),
    );
    assert.equal(
      db.prepare("SELECT outcome_profile FROM plana_provisioning WHERE org_id='north'").get()
        ?.outcome_profile,
      "standard",
    );
    const reserve = db.prepare(
      "UPDATE OR IGNORE plana_provisioning SET reporting_id=? WHERE org_id=?",
    );
    assert.equal(reserve.run("a".repeat(64), "north").changes, 1);
    assert.equal(reserve.run("a".repeat(64), "south").changes, 0);
    const claim = db.prepare(
      "UPDATE OR IGNORE plana_provisioning SET connection_id=?,app_id=?,bot_id=?,group_id=?,bucket=? WHERE org_id=?",
    );
    const keys = ["connection", "app", "bot", "group", "bucket"];
    assert.equal(claim.run(...keys, "north").changes, 1);
    for (const same of keys) {
      assert.equal(
        claim.run(...keys.map((k) => (k === same ? k : k + "-south")), "south").changes,
        0,
      );
    }
    assert.equal(claim.run(...keys.map((k) => k + "-south"), "south").changes, 1);
    assert.equal(
      db.prepare("SELECT org_id FROM plana_provisioning WHERE connection_id=?").get("connection")
        ?.org_id,
      "north",
    );
  } finally {
    db.close();
  }
});
