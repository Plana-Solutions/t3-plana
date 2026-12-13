import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ensureCompanyConnection } from "./executor.ts";

const company = {
  api: "/api/organizations/test",
  key: "plana-dev-north",
  app: "app_north",
  source: "app_base",
  expected: "plana-dev-north",
};

it.effect("seeds a new company connection with Executor's all-tools policy for its own copy", () =>
  Effect.gen(function* () {
    const created: unknown[] = [];
    const result = yield* ensureCompanyConnection(
      (_, body) =>
        Effect.sync(() => {
          if (body !== undefined) created.push(body);
          return created.length
            ? [{ id: company.key, policy: { apps: [{ app: company.app }] } }]
            : [];
        }),
      { ...company, expected: undefined },
    );
    assert.equal(result, company.key);
    assert.deepEqual(created, [
      {
        id: company.key,
        name: company.key,
        apps: [
          {
            app: company.app,
            runsAs: [{ kind: "app" }],
            tools: { kind: "all" },
            events: { kind: "all" },
          },
        ],
      },
    ]);
  }),
);

it.effect("keeps Executor's app, account and tool choices on retry and verification", () =>
  Effect.gen(function* () {
    const policy = {
      apps: [
        {
          app: "app_finance",
          runsAs: [{ kind: "account", id: "acc_finance" }],
          tools: { kind: "readOnly" },
        },
        {
          app: company.app,
          runsAs: [{ kind: "app" }],
          tools: { kind: "selected", names: ["cases.list", "files.list"] },
        },
      ],
    };
    for (const expected of [undefined, company.key]) {
      const result = yield* ensureCompanyConnection(
        (_, body) =>
          body === undefined
            ? Effect.succeed([
                { id: "other", policy: { apps: [{ app: company.source }] } },
                { id: company.key, policy },
              ])
            : Effect.die("must not change an existing connection"),
        { ...company, expected },
      );
      assert.equal(result, company.key);
    }
  }),
);

it.effect("rejects a missing or misbound connection without recreating a revoked grant", () =>
  Effect.gen(function* () {
    for (const list of [
      [],
      [{ id: "other", policy: { apps: [{ app: company.app }] } }],
      [{ id: company.key, policy: { apps: [{ app: "app_south" }] } }],
      [{ id: company.key, policy: { apps: [{ app: company.app }, { app: company.source }] } }],
    ]) {
      const result = yield* Effect.flip(
        ensureCompanyConnection(
          (_, body) => (body === undefined ? Effect.succeed(list) : Effect.die("unexpected write")),
          company,
        ),
      );
      assert.equal(result, "Wrong connection");
    }
  }),
);
