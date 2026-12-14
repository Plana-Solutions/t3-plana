import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeSqlite from "node:sqlite";

import { setDeveloperRole, type AuthDbQuery } from "./developer-role.ts";

const database = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT);
    INSERT INTO user VALUES ('u1', 'dev@plana.test'), ('u2', 'admin@acme.test');
    INSERT INTO member VALUES ('m1', 'internal', 'u1', 'owner'), ('m2', 'acme', 'u2', 'admin');`);
  const query: AuthDbQuery = (sql, params) => Effect.sync(() => db.prepare(sql).all(...params));
  const roles = () =>
    db
      .prepare("SELECT role FROM member ORDER BY id")
      .all()
      .map((row) => row.role);
  return { query, roles };
};

const input = { orgId: "internal", email: "Dev@Plana.test", apply: true } as const;

it.effect("grants and revokes developer without touching other roles, once applied", () =>
  Effect.gen(function* () {
    const { query, roles } = database();
    const dry = yield* setDeveloperRole(query, { ...input, action: "grant", apply: false });
    assert.deepEqual(dry, {
      before: "owner",
      after: "owner,developer",
      applied: false,
      inspect: false,
    });
    assert.deepEqual(roles(), ["owner", "admin"]);

    assert.isTrue((yield* setDeveloperRole(query, { ...input, action: "grant" })).inspect);
    assert.isFalse((yield* setDeveloperRole(query, { ...input, action: "grant" })).applied);
    assert.deepEqual(roles(), ["owner,developer", "admin"]);

    assert.isFalse((yield* setDeveloperRole(query, { ...input, action: "revoke" })).inspect);
    assert.deepEqual(roles(), ["owner", "admin"]);
  }),
);

it.effect("refuses anyone outside the internal organization and a concurrent role change", () =>
  Effect.gen(function* () {
    const { query, roles } = database();
    const outsider = setDeveloperRole(query, {
      ...input,
      email: "admin@acme.test",
      action: "grant",
    });
    assert.isTrue(yield* Effect.isFailure(outsider));

    const raced: AuthDbQuery = (sql, params) =>
      sql.startsWith("UPDATE")
        ? query("UPDATE member SET role = ? WHERE id = ?", ["admin", "m1"]).pipe(
            Effect.andThen(query(sql, params)),
          )
        : query(sql, params);
    assert.isTrue(yield* Effect.isFailure(setDeveloperRole(raced, { ...input, action: "grant" })));
    assert.deepEqual(roles(), ["admin", "admin"]);
  }),
);
