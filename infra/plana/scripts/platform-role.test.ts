import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeSqlite from "node:sqlite";

import { setPlatformRole, type AuthDbQuery } from "./platform-role.ts";

const database = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT UNIQUE, role TEXT, emailVerified INTEGER, name TEXT, createdAt TEXT, updatedAt TEXT);
    CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT);
    INSERT INTO user (id,email,emailVerified) VALUES ('u1', 'dev@plana.test',1), ('u2', 'admin@acme.test',0);
    INSERT INTO member VALUES ('m1', 'internal', 'u1', 'owner'), ('m2', 'acme', 'u2', 'admin');`);
  const query: AuthDbQuery = (sql, params) => Effect.sync(() => db.prepare(sql).all(...params));
  const roles = () =>
    db
      .prepare("SELECT role FROM member ORDER BY id")
      .all()
      .map((row) => row.role);
  return { query, roles };
};

const input = { email: "Dev@Plana.test", apply: true } as const;

it.effect("grants and revokes developer without touching other roles, once applied", () =>
  Effect.gen(function* () {
    const { query, roles } = database();
    const dry = yield* setPlatformRole(query, { ...input, action: "developer", apply: false });
    assert.deepEqual(dry, {
      before: "user",
      after: "developer",
      applied: false,
    });
    assert.deepEqual(roles(), ["owner", "admin"]);

    assert.isTrue((yield* setPlatformRole(query, { ...input, action: "developer" })).applied);
    assert.isFalse((yield* setPlatformRole(query, { ...input, action: "developer" })).applied);
    assert.deepEqual(roles(), ["owner", "admin"]);

    assert.isTrue((yield* setPlatformRole(query, { ...input, action: "user" })).applied);
    assert.deepEqual(roles(), ["owner", "admin"]);
  }),
);

it.effect("refuses an unverified account and a concurrent role change", () =>
  Effect.gen(function* () {
    const { query, roles } = database();
    const outsider = setPlatformRole(query, {
      ...input,
      email: "admin@acme.test",
      action: "developer",
    });
    assert.isTrue(yield* Effect.isFailure(outsider));

    const raced: AuthDbQuery = (sql, params) =>
      sql.startsWith("UPDATE")
        ? query("UPDATE user SET role = ? WHERE id = ?", ["support", "u1"]).pipe(
            Effect.andThen(query(sql, params)),
          )
        : query(sql, params);
    assert.isTrue(
      yield* Effect.isFailure(setPlatformRole(raced, { ...input, action: "developer" })),
    );
    assert.deepEqual(roles(), ["owner", "admin"]);
  }),
);

it.effect("bootstraps an unprivileged account without a company", () =>
  Effect.gen(function* () {
    const { query, roles } = database();
    const staff = { ...input, email: "new@plana.test" };
    yield* setPlatformRole(query, { ...staff, action: "create" });
    assert.equal((yield* setPlatformRole(query, { ...staff, action: "status" })).before, "pending");
    assert.isTrue(
      yield* Effect.isFailure(setPlatformRole(query, { ...staff, action: "superadmin" })),
    );
    assert.deepEqual(roles(), ["owner", "admin"]);
  }),
);
