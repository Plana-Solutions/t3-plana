#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export type AuthDbQuery = (
  sql: string,
  params: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<unknown>, string>;

const encodeResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const UserRows = Schema.Array(
  Schema.Struct({ id: Schema.String, role: Schema.String, verified: Schema.Number }),
);
const actions = ["status", "create", "user", "support", "developer", "superadmin"] as const;

export const setPlatformRole = Effect.fn("PlatformRole.set")(function* (
  query: AuthDbQuery,
  input: {
    readonly email: string;
    readonly action: (typeof actions)[number];
    readonly apply: boolean;
  },
) {
  const email = input.email.trim().toLowerCase();
  if (!Schema.is(Schema.String.check(Schema.isPattern(/^[^@\s]+@[^@\s]+$/)))(email))
    return yield* Effect.fail("Invalid email");
  const [user] = yield* query(
    "SELECT id, coalesce(role, 'user') AS role, emailVerified AS verified FROM user WHERE email = ?",
    [email],
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(UserRows)),
    Effect.mapError(() => "Could not read the account"),
  );
  if (input.action === "create") {
    if (user) return yield* Effect.fail("Account already exists");
    if (input.apply)
      yield* query(
        "INSERT INTO user (id,name,email,emailVerified,role,createdAt,updatedAt) VALUES (lower(hex(randomblob(16))),?,?,0,'pending',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        [email, email],
      );
    return { before: null, after: "pending", applied: input.apply };
  }
  if (!user) return yield* Effect.fail("Account not found");
  const after = input.action === "status" ? user.role : input.action;
  if (input.action !== "status" && after !== "user" && !user.verified)
    return yield* Effect.fail("Verify the email first");
  const applied = input.apply && after !== user.role;
  if (applied) {
    const changed = yield* query(
      "UPDATE user SET role = ?, updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND email = ? AND coalesce(role,'user') = ? AND (emailVerified = 1 OR ? = 'user') RETURNING id",
      [after, user.id, email, user.role, after],
    );
    if (!changed.length) return yield* Effect.fail("Account changed meanwhile. Run again.");
  }
  return { before: user.role, after, applied };
});

const QueryResponse = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.Array(Schema.Struct({ results: Schema.Array(Schema.Unknown) })),
});

const command = Command.make(
  "platform-role",
  {
    database: Flag.String("database").pipe(
      Flag.withDescription("ID of the stage's PlanaAuthDb D1 database"),
    ),
    email: Flag.String("email"),
    action: Flag.Literals("action", actions).pipe(Flag.withDefault("status" as const)),
    apply: Flag.Boolean("apply").pipe(Flag.withDefault(false)),
  },
  Effect.fn("PlatformRole.run")(function* ({ database, email, action, apply }) {
    const account = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID");
    const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
    const client = yield* HttpClient.HttpClient;
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/d1/database/${encodeURIComponent(database)}/query`;
    const query: AuthDbQuery = (sql, params) =>
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.bearerToken(Redacted.value(token)),
        HttpClientRequest.bodyJsonUnsafe({ sql, params }),
        client.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(QueryResponse)),
        Effect.mapError(() => "D1 query failed. Check the account, database ID and token."),
        Effect.flatMap(({ success, result }) =>
          success && result[0]
            ? Effect.succeed(result[0].results)
            : Effect.fail("D1 rejected the query"),
        ),
      );
    const result = yield* setPlatformRole(query, { email, action, apply });
    yield* Console.log(
      yield* encodeResult({
        email,
        action,
        dryRun: !apply || action === "status",
        ...result,
      }),
    );
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provide(Layer.merge(FetchHttpClient.layer, NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
