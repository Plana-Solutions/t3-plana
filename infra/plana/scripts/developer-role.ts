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

import { hasDeveloperRole, withDeveloperRole } from "@t3tools/shared/planaRoles";

export type AuthDbQuery = (
  sql: string,
  params: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<unknown>, string>;

const encodeResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const MemberRows = Schema.Array(Schema.Struct({ id: Schema.String, role: Schema.String }));

export const setDeveloperRole = Effect.fn("DeveloperRole.set")(function* (
  query: AuthDbQuery,
  input: {
    readonly orgId: string;
    readonly email: string;
    readonly action: "status" | "grant" | "revoke";
    readonly apply: boolean;
  },
) {
  const [member] = yield* query(
    "SELECT m.id, m.role FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND u.email = ?",
    [input.orgId, input.email.trim().toLowerCase()],
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(MemberRows)),
    Effect.mapError(() => "Could not read the membership"),
  );
  if (!member) return yield* Effect.fail("Not a member of the internal organization");
  const after =
    input.action === "status"
      ? member.role
      : withDeveloperRole(member.role, input.action === "grant");
  const applied = input.apply && after !== member.role;
  if (applied) {
    const changed = yield* query(
      "UPDATE member SET role = ? WHERE id = ? AND role = ? RETURNING id",
      [after, member.id, member.role],
    );
    if (changed.length === 0) return yield* Effect.fail("The roles changed meanwhile. Run again.");
  }
  return {
    before: member.role,
    after,
    applied,
    inspect: hasDeveloperRole(applied ? after : member.role),
  };
});

const QueryResponse = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.Array(Schema.Struct({ results: Schema.Array(Schema.Unknown) })),
});

const command = Command.make(
  "developer-role",
  {
    database: Flag.String("database").pipe(
      Flag.withDescription("ID of the stage's PlanaAuthDb D1 database"),
    ),
    email: Flag.String("email"),
    action: Flag.Literals("action", ["status", "grant", "revoke"]).pipe(
      Flag.withDefault("status" as const),
    ),
    apply: Flag.Boolean("apply").pipe(Flag.withDefault(false)),
  },
  Effect.fn("DeveloperRole.run")(function* ({ database, email, action, apply }) {
    const orgId = yield* Config.NonEmptyString("PLANA_INTERNAL_ORG_ID");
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
    const result = yield* setDeveloperRole(query, { orgId, email, action, apply });
    yield* Console.log(
      yield* encodeResult({
        organizationId: orgId,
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
