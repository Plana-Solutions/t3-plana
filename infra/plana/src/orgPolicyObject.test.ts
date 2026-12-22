// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeInMemoryOrgPolicyStorage, testRuntime } from "./policyTestLayer.ts";
import * as OrgPolicyObject from "./orgPolicyObject.ts";
import { PolicyControlPlane, computePolicyEtag, layer as policyLayer } from "./service.ts";
import { registerChatSql } from "./sharedChats.ts";

describe("OrgPolicyObject SQLite storage", () => {
  it.effect("keeps issued prompt labels across restarts without replacing earlier revisions", () =>
    Effect.gen(function* () {
      const { makeHandler } = yield* makeInMemoryOrgPolicyStorage;
      const handler = yield* makeHandler;
      const first = { claudeAgent: "a@1", codex: "" };
      yield* handler.rememberPrompts("one", first);
      yield* handler.rememberPrompts("two", { ...first, claudeAgent: "a@2" });
      assert.deepEqual(yield* (yield* makeHandler).promptVersions(["one", "unknown"]), [
        { revision: "one", ...first },
      ]);
    }).pipe(Effect.provideService(Alchemy.RuntimeContext, testRuntime)),
  );
  it.effect(
    "rolls back policy writes when audit logging fails and enforces If-Match preconditions",
    () =>
      Effect.gen(function* () {
        const { db, makeHandler } = yield* makeInMemoryOrgPolicyStorage;
        const handler = yield* makeHandler;

        const fakeObjects = {
          jurisdiction: () => ({
            getByName: () => handler,
          }),
        } as unknown as Effect.Success<typeof OrgPolicyObject.OrgPolicyObject>;

        const layer = policyLayer.pipe(
          Layer.provide(OrgPolicyObject.layerPolicyStorage(fakeObjects, testRuntime)),
        );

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

          // Rejecting the audit insert must also roll back the policy write.
          db.exec(
            "CREATE TRIGGER reject_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
          );
          const failed = yield* plane
            .putOrgPolicy({
              orgId: "org_acme",
              actor: "admin-2",
              document: { schemaVersion: 1, organization: "Unlogged" },
            })
            .pipe(Effect.flip);
          assert.equal(failed._tag, "PolicyStoreError");
          db.exec("DROP TRIGGER reject_audit");
          assert.equal((yield* plane.getOrgPolicy("org_acme")).etag, v1.etag);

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
      }),
  );
});

it.effect("activates only a newer runtime for the same company outside the editable policy", () =>
  Effect.gen(function* () {
    const { db, makeHandler } = yield* makeInMemoryOrgPolicyStorage;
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
    assert.isFalse(yield* handler.activate(runtime, { ...grant, resource: grant.resource + "2" }));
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
  }).pipe(Effect.provideService(Alchemy.RuntimeContext, testRuntime)),
);

it("keeps a company assignment intact on a conflicting D1 claim", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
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
});

it("grants a shared chat only when every address is a distinct current colleague", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(
    NodeFS.readFileSync(new URL("../migrations/0002_shared_chats.sql", import.meta.url), "utf8"),
  );
  db.exec(`
    CREATE TABLE user(id TEXT PRIMARY KEY, email TEXT UNIQUE);
    CREATE TABLE member(id TEXT PRIMARY KEY, userId TEXT UNIQUE, organizationId TEXT);
    INSERT INTO user VALUES ('o','owner@test'), ('a','a@test'), ('b','b@test'), ('c','c@test');
    INSERT INTO member VALUES ('mo','o','north'), ('ma','a','north'), ('mb','b','north'), ('mc','c','south');
  `);
  const register = db.prepare(registerChatSql);
  const grant = (...emails: string[]) =>
    register.run(JSON.stringify(emails), "north", "o", "chat", "env", "Title").changes;
  for (const invalid of ["owner@test", "a@test", "c@test", "missing@test"]) {
    assert.equal(grant("a@test", invalid), 0);
  }
  assert.equal(grant("a@test", "b@test"), 2);
  assert.deepEqual(
    db
      .prepare(
        "SELECT viewer_member FROM plana_chat_access WHERE owner_member='mo' ORDER BY viewer_member",
      )
      .all()
      .map((row) => row.viewer_member),
    ["ma", "mb"],
  );
});
