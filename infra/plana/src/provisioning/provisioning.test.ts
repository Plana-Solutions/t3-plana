import { resolvePermissionGroup } from "@alchemy.run/cloudflare/ApiToken";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as ConfigProvider from "effect/ConfigProvider";
import { provisioningConfigForStage } from "./workflow.ts";
import * as Clock from "effect/Clock";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import { workspaceMcp, workspaceToken } from "./workspace.ts";
import { allowedFilePath } from "./appFiles.ts";
import { authenticateAppRequest, parseAppRequest } from "./appApi.ts";
import { makeRegistry } from "./propertyRegistry.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { companyFileId, orgPrefix } from "../projectFiles.ts";
import { ensureCopy } from "./copy.ts";
import { ensureCompanyConnection, verifyDevAccess, verifyDevAssignment } from "./executor.ts";
import { executorNextOrigin, type ExistingDevConfig } from "./model.ts";
import { provisionStorage, verifyAccess, type StorageConfig } from "./storage.ts";
import { matchesReader } from "./verify.ts";

const company = {
  api: "/api/organizations/test",
  key: "plana-dev-north",
  app: "app_north",
  source: "app_base",
  expected: "plana-dev-north",
};

const storageConfig: StorageConfig = {
  accountId: "acc_eu_123",
  cloudflareToken: Redacted.make("cf-provision-token"),
  infisicalToken: Redacted.make("infisical-provision-token"),
};

interface FakeToken {
  id: string;
  name: string;
  status: string;
  policies: Array<{
    effect: string;
    resources: Record<string, string>;
    permission_groups: Array<{ id?: string; name: string }>;
  }>;
}

const permName = (id: string) =>
  id === resolvePermissionGroup("Workers R2 Storage Bucket Item Read").id
    ? "Workers R2 Storage Bucket Item Read"
    : "Workers R2 Storage Bucket Item Write";

const makeFakeStorageClient = (state: {
  buckets: Map<string, { name: string; jurisdiction: string }>;
  tokens: FakeToken[];
  secrets: Map<string, string>;
  writes: string[];
}) => {
  let seq = 0;
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [k, v] of request.urlParams) {
          url.searchParams.append(k, typeof v === "string" ? v : Redacted.value(v));
        }
        const json = (status: number, body: unknown) =>
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              status,
              headers: { "content-type": "application/json" },
            }),
          );
        const bodyText =
          request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : undefined;
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;

        if (url.hostname === "api.cloudflare.com") {
          const r2Prefix = `/client/v4/accounts/${storageConfig.accountId}/r2/buckets`;
          if (url.pathname.startsWith(r2Prefix)) {
            const jurisdiction = request.headers["cf-r2-jurisdiction"];
            if (request.method === "GET") {
              const name = url.pathname.slice(r2Prefix.length + 1);
              const existing = state.buckets.get(name);
              if (!existing)
                return json(404, {
                  success: false,
                  errors: [{ code: 10006, message: "The specified bucket does not exist." }],
                });
              return json(200, { success: true, result: existing });
            }
            if (request.method === "POST") {
              const name = String(body?.name ?? "");
              state.writes.push(`bucket:${name}`);
              const created = { name, jurisdiction: jurisdiction ?? "default" };
              state.buckets.set(name, created);
              return json(200, { success: true, result: created });
            }
          }
          const tokensPath = `/client/v4/accounts/${storageConfig.accountId}/tokens`;
          if (url.pathname === tokensPath || url.pathname.startsWith(tokensPath + "/")) {
            if (request.method === "GET") {
              const tokens = state.tokens.map((token) => ({
                ...token,
                policies: token.policies.map((policy) => ({
                  id: "policy",
                  ...policy,
                  permission_groups: policy.permission_groups.map((group) => ({
                    id: "group",
                    ...group,
                  })),
                })),
              }));
              if (url.pathname === tokensPath) {
                return json(200, {
                  success: true,
                  result_info: { total_pages: 1 },
                  result: tokens,
                });
              }
              const token = tokens.find((item) => url.pathname === tokensPath + "/" + item.id);
              return token
                ? json(200, { success: true, result: token })
                : json(404, { success: false });
            }
            if (request.method === "POST") {
              const id = `tok_${++seq}`;
              const name = String(body?.name ?? "");
              state.writes.push(`token:${name}`);
              const rawPolicies = (body?.policies ?? []) as Array<{
                effect: string;
                resources: Record<string, string>;
                permission_groups: Array<{ id: string }>;
              }>;
              const policies = rawPolicies.map((p) => ({
                effect: p.effect,
                resources: p.resources,
                permission_groups: p.permission_groups.map((g) => ({
                  id: g.id,
                  name: permName(g.id),
                })),
              }));
              state.tokens.push({ id, name, status: "active", policies });
              return json(200, {
                success: true,
                result: { id, value: `secret-value-${id}` },
              });
            }
          }
        }

        if (url.hostname === "eu.infisical.com") {
          const secretName = url.pathname.split("/").pop()!;
          const secretPath =
            request.method === "GET"
              ? url.searchParams.get("secretPath")
              : String(body?.secretPath ?? "");
          const key = `${secretPath}/${secretName}`;
          const secretResponse = (secretValue: string) =>
            json(200, {
              secret: {
                id: "secret",
                _id: "secret",
                workspace: "workspace",
                environment: "dev",
                version: 1,
                type: "shared",
                secretKey: secretName,
                secretValue,
                secretComment: "",
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                secretValueHidden: false,
                secretPath,
              },
            });
          if (request.method === "GET") {
            const value = state.secrets.get(key);
            if (value === undefined) return json(404, { message: "not found" });
            return secretResponse(value);
          }
          if (request.method === "POST") {
            const value = String(body?.secretValue ?? "");
            state.writes.push(`secret:${key}`);
            state.secrets.set(key, value);
            return secretResponse(value);
          }
        }

        return json(404, { error: "unhandled" });
      }),
    ),
  );
};

it.effect("reports a denied token inventory lookup without attempting creation", () =>
  Effect.gen(function* () {
    const methods: string[] = [];
    const client = HttpClient.make((request) => {
      methods.push(request.method);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            {
              success: false,
              errors: [{ code: 10000, message: "Authentication error" }],
            },
            { status: 403 },
          ),
        ),
      );
    });
    const error = yield* provisionStorage(storageConfig, {
      orgId: "org_denied",
      stage: "dev",
    }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
    assert.equal(error, "Cloudflare token listing");
    assert.deepEqual(methods, ["GET"]);
  }),
);

it.effect("provisions EU R2 bucket, scoped tokens, and Infisical secrets idempotently", () =>
  Effect.gen(function* () {
    const state = {
      buckets: new Map<string, { name: string; jurisdiction: string }>(),
      tokens: [] as FakeToken[],
      secrets: new Map<string, string>(),
      writes: [] as string[],
    };
    const layer = makeFakeStorageClient(state);
    const first = yield* provisionStorage(storageConfig, {
      orgId: "org_north",
      stage: "prod",
    }).pipe(Effect.provide(layer));

    const id = yield* companyFileId("org_north");
    assert.equal(first.bucket, `plana-files-prod-${id}`);
    assert.equal(first.secret, `R2_${id.toUpperCase()}`);
    assert.equal(first.account, storageConfig.accountId);
    assert.notEqual(first.reader, first.parent);
    assert.equal(state.buckets.get(first.bucket)?.jurisdiction, "eu");
    assert.equal(state.writes.length, 5);

    const readerJson = JSON.parse(state.secrets.get(`/executor-files/${first.secret}`)!) as Record<
      string,
      string
    >;
    assert.equal(readerJson.R2_BUCKET, first.bucket);
    assert.equal(readerJson.R2_ORG_PREFIX, orgPrefix("org_north"));
    assert.equal(readerJson.R2_ACCESS_KEY_ID, first.reader);
    assert.match(readerJson.R2_SECRET_ACCESS_KEY!, /^[0-9a-f]{64}$/);

    const parentJson = JSON.parse(state.secrets.get(`/plana-parents/${first.secret}`)!) as Record<
      string,
      string
    >;
    assert.equal(parentJson.orgId, "org_north");
    assert.equal(parentJson.bucketName, first.bucket);
    assert.equal(parentJson.accessKeyId, first.parent);
    assert.equal(parentJson.region, "auto");

    // Retrying with matching Cloudflare + Infisical state performs zero new writes.
    const second = yield* provisionStorage(storageConfig, {
      orgId: "org_north",
      stage: "prod",
    }).pipe(Effect.provide(layer));
    assert.deepEqual(second, first);
    assert.equal(state.writes.length, 5);

    for (const [path, mismatched] of [
      ["executor-files", { ...readerJson, R2_ORG_PREFIX: orgPrefix("org_south") }],
      ["plana-parents", { ...parentJson, accessKeyId: first.reader }],
    ] as const) {
      const key = `/${path}/${first.secret}`;
      const original = state.secrets.get(key)!;
      state.secrets.set(key, JSON.stringify(mismatched));
      const error = yield* provisionStorage(storageConfig, {
        orgId: "org_north",
        stage: "prod",
      }).pipe(Effect.provide(layer), Effect.flip);
      assert.equal(error, "Ambiguous one-time token");
      assert.equal(state.writes.length, 5);
      state.secrets.set(key, original);
    }
  }),
);

it.effect("refuses to create a duplicate token when Cloudflare and Infisical disagree", () =>
  Effect.gen(function* () {
    const id = yield* companyFileId("org_split");
    const bucket = `plana-files-dev-${id}`;
    const state = {
      buckets: new Map<string, { name: string; jurisdiction: string }>(),
      tokens: [
        {
          id: "tok_orphan",
          name: `plana-dev-${id}-parent`,
          status: "active",
          policies: [
            {
              effect: "allow",
              resources: {
                [`com.cloudflare.edge.r2.bucket.${storageConfig.accountId}_eu_${bucket}`]: "*",
              },
              permission_groups: [{ name: "Workers R2 Storage Bucket Item Read" }],
            },
          ],
        },
      ],
      secrets: new Map<string, string>(),
      writes: [] as string[],
    };
    const provision = provisionStorage(storageConfig, { orgId: "org_split", stage: "dev" }).pipe(
      Effect.provide(makeFakeStorageClient(state)),
      Effect.flip,
    );
    assert.equal(yield* provision, "Ambiguous one-time token");
    state.tokens[0]!.name = "";
    assert.equal(yield* provision, "Incomplete token inventory");
    assert.deepEqual(state.writes, []);
  }),
);

it.effect(
  "only accepts the pinned development app, key and bucket for the internal organization",
  () =>
    Effect.gen(function* () {
      const orgId = "org_dev";
      const id = yield* companyFileId(orgId);
      const storage = {
        bucket: "plana-files-dev-" + id,
        account: storageConfig.accountId,
        reader: "reader",
        parent: "parent",
        secret: "R2_" + id.toUpperCase(),
      };
      const executor = {
        app: company.app,
        source: company.source,
        slug: "north",
        bot: "bot",
        group: "group",
        deployment: "deployment",
        commit: "commit",
        connection: "plana-dev-" + id,
        fileKey: "a".repeat(43),
      };
      const config: ExistingDevConfig = {
        ...storageConfig,
        nextOrigin: executorNextOrigin,
        nextOrg: "org",
        nextDevelopers: "developers",
        propertyBase: executor.source,
        propertyCommit: executor.commit,
        assignment: {
          orgId,
          storage,
          executor,
          assessment: { app: executor.app, deployment: executor.deployment, profile: "property" },
        },
      };
      const input = { orgId, storage, executor, outcomeProfile: null, stage: "dev" as const };
      assert.deepEqual(yield* verifyDevAssignment(config, { ...input, executor: null }), executor);
      assert.deepEqual(yield* verifyDevAssignment(config, input), executor);
      const env = {
        PLANA_DEV_ASSIGNMENT: JSON.stringify(config.assignment),
        PLANA_INTERNAL_ORG_ID: orgId,
        PLANA_PROVISION_CF_ACCOUNT_ID: storage.account,
        PLANA_NEXT_ORG: config.nextOrg,
        PLANA_NEXT_DEVELOPERS: config.nextDevelopers,
        PLANA_PROPERTY_BASE: executor.source,
        PLANA_PROPERTY_COMMIT: executor.commit,
        PLANA_DEV_FILE_READER: "reader",
        PLANA_DEV_TOKEN_READER: "inventory",
        PLANA_PARENT_READER: "parent",
      };
      const load = (stage: string, overrides: Record<string, string> = {}) =>
        provisioningConfigForStage(stage).pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ ...env, ...overrides })),
          ),
        );
      assert.isNotNull(yield* load("dev"));
      assert.isNull(yield* load("prod"));
      for (const invalid of [
        { PLANA_DEV_TOKEN_READER: "" },
        { PLANA_INTERNAL_ORG_ID: "other" },
        { PLANA_PROPERTY_COMMIT: "" },
        {
          PLANA_DEV_ASSIGNMENT: JSON.stringify({
            ...config.assignment,
            assessment: { ...config.assignment.assessment, deployment: "other" },
          }),
        },
      ]) {
        assert.isFalse(yield* Effect.isSuccess(load("dev", invalid).pipe(Effect.sandbox)));
      }
      yield* verifyDevAssignment(config, { ...input, outcomeProfile: "property" });
      assert.equal(
        yield* Effect.flip(verifyDevAssignment(config, { ...input, outcomeProfile: "standard" })),
        "settings",
      );
      const access = (role: string, canUse = true, canManage = false) =>
        verifyDevAccess(
          (path) =>
            Effect.succeed(
              path.endsWith("/access")
                ? {
                    app: executor.app,
                    creator: "owner",
                    revision: "1",
                    audience: { kind: "groups" },
                    canUse,
                    canManage,
                  }
                : { members: [{ id: executor.bot, role }] },
            ),
          config.nextOrg,
          "user",
          executor,
        );
      yield* access("member");
      for (const role of ["owner", "admin", "member,admin"]) {
        assert.equal(yield* Effect.flip(access(role)), "bot");
      }
      assert.equal(yield* Effect.flip(access("member", true, true)), "bot");
      assert.equal(yield* Effect.flip(access("member", false)), "bot");
      for (const change of [
        { stage: "prod" as const },
        { stage: "staging" as const },
        { orgId: "other" },
        { storage: { ...storage, bucket: "plana-files-prod-" + id } },
        { executor: { ...executor, app: company.source } },
        { executor: { ...executor, fileKey: "b".repeat(43) } },
      ]) {
        assert.equal(
          yield* Effect.flip(verifyDevAssignment(config, { ...input, ...change })),
          "conflict",
        );
      }
    }),
);

it.effect("rejects mis-scoped token policies during verifyAccess", () =>
  Effect.gen(function* () {
    const state = {
      buckets: new Map<string, { name: string; jurisdiction: string }>(),
      tokens: [
        {
          id: "tok_reader",
          name: "plana-prod-x-reader",
          status: "active",
          policies: [
            {
              effect: "allow",
              resources: {
                [`com.cloudflare.edge.r2.bucket.${storageConfig.accountId}_eu_other`]: "*",
              },
              permission_groups: [{ name: "Workers R2 Storage Bucket Item Read" }],
            },
          ],
        },
      ],
      secrets: new Map<string, string>(),
      writes: [] as string[],
    };
    const error = yield* Effect.flip(
      verifyAccess(storageConfig, {
        account: storageConfig.accountId,
        bucket: "plana-files-prod-expected",
        reader: "tok_reader",
        parent: "tok_parent",
        secret: "R2_000000000000000000000000",
      }).pipe(Effect.provide(makeFakeStorageClient(state))),
    );
    assert.equal(error, "Token policy mismatch");
  }),
);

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

it.effect("uses running Apps v2 source and reconciles a lost create without another app", () =>
  Effect.gen(function* () {
    const base = {
      id: "app_base",
      name: "base",
      slug: "base",
      repository: "repo",
      hostDeployment: "running",
    };
    const copy = {
      id: "app_north",
      name: company.key,
      slug: "north",
      repository: null,
      hostDeployment: null as string | null,
    };
    const source = [
      { path: "index.ts", content: "approved" },
      {
        path: "policy.ts",
        content:
          'export const policyOrigin = "https://plana-policy-api-dev.plana-marketing-site.workers.dev";\n',
      },
    ];
    const files = [
      source[0],
      {
        path: "policy.ts",
        content: 'export const policyOrigin = "https://policy.planasolutions.ai";\n',
      },
    ];
    const input = {
      ...company,
      stage: "prod",
      expected: undefined,
      requireLegacyPolicy: true,
      commit: "approved",
      intent: null,
    } as const;
    const writes: string[] = [];
    let intent: string | null = null;
    let available = false;
    let drift = false;
    const request = (path: string, body?: unknown) =>
      Effect.gen(function* () {
        if (body) writes.push(path);
        if (path.endsWith("/apps")) {
          if (body) {
            assert.deepEqual(body, { name: company.key, files });
            assert.equal(intent, "app_base/approved");
            available = true;
            return yield* Effect.fail("lost response");
          }
          return [];
        }
        if (path === company.api + "/resources?view=managed") {
          return { apps: (available ? [base, copy] : [base]).map((app) => ({ app })) };
        }
        if (path.endsWith("/app_base/source"))
          return { files: source, id: "running", sourceCommit: "approved" };
        if (path.endsWith("/app_north/workspace"))
          return {
            files: drift ? [{ path: "index.ts", content: "draft" }] : files,
            revision: { commit: "fresh" },
          };
        if (path.endsWith("/app_north/deploy")) {
          assert.deepEqual(body, { commit: "fresh" });
          copy.hostDeployment = "deployed";
          return {};
        }
        if (path.endsWith("/app_north/source"))
          return { files, id: "deployed", sourceCommit: "fresh" };
        return yield* Effect.die("unexpected request");
      });
    const run = () =>
      ensureCopy(
        request,
        (value) =>
          Effect.sync(() => {
            intent = value;
          }),
        { ...input, intent },
      );
    const policy = source[1]!;
    const original = policy.content;
    policy.content += "export const changed = true;";
    assert.equal(yield* Effect.flip(run()), "Incompatible property template");
    assert.equal(intent, null);
    assert.deepEqual(writes, []);
    policy.content = original;
    assert.equal(yield* Effect.flip(run()), "lost response");
    drift = true;
    assert.equal(yield* Effect.flip(run()), "Working files changed");
    drift = false;
    assert.equal((yield* run()).hostDeployment, "deployed");
    copy.hostDeployment = "other";
    assert.equal(yield* Effect.flip(run()), "Check deployed copy");
    assert.deepEqual(writes, [
      "/api/organizations/test/apps",
      "/api/organizations/test/apps/app_north/deploy",
    ]);
  }),
);

it("requires the assigned EU bucket, organization path and reader even for an empty listing", () => {
  const storage = {
    account: "account",
    bucket: "north-files",
    parent: "writer",
    reader: "read",
    secret: "R2_000000000000000000000000",
  } as const;
  const url =
    "https://account.eu.r2.cloudflarestorage.com/north-files/orgs/north/files/plana-verification?X-Amz-Credential=read%2Fdate";
  assert.isTrue(matchesReader("north", storage, { url }));
  for (const field of ["account.eu", "north-files", "orgs/north", "read"]) {
    assert.isFalse(matchesReader("north", storage, { url: url.replace(field, "south") }));
  }
});

it.effect("only the registered app can request short-lived reads under its company prefix", () =>
  Effect.gen(function* () {
    const now = 123456;
    const message = JSON.stringify({
      app: "app_north",
      timestamp: now,
      operation: "get",
      key: "orgs/north/files/one.pdf",
      expires: 300,
    });
    const { signature, publicKey } = yield* Effect.promise(async () => {
      const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      const publicKey = await crypto.subtle.exportKey("raw", keys.publicKey);
      const signature = await crypto.subtle.sign(
        "Ed25519",
        keys.privateKey,
        new TextEncoder().encode(message),
      );
      return {
        signature: Buffer.from(signature).toString("base64url"),
        publicKey: Buffer.from(publicKey).toString("base64url"),
      };
    });
    const check = (body: string, app: string, time: number) =>
      parseAppRequest(body).pipe(
        Effect.flatMap((signed) => authenticateAppRequest(signed, signature, app, publicKey, time)),
        Effect.isSuccess,
      );
    assert.isTrue(yield* check(message, "app_north", now));
    assert.isFalse(yield* check(message, "app_south", now));
    assert.isFalse(yield* check(message.replace("one", "two"), "app_north", now));
    assert.isFalse(yield* check(message, "app_north", now + 61000));
    assert.isTrue(allowedFilePath("north", "orgs/north/files/one.pdf", false, true));
    assert.isFalse(allowedFilePath("north", "orgs/north/files/one.pdf", false, false));
    assert.isTrue(allowedFilePath("north", "orgs/north/files/plana-verification", false, false));
    assert.isTrue(allowedFilePath("north", "orgs/north/projects/case-1/outputs/", true, true));
    for (const key of [
      "orgs/south/files/a",
      "orgs/north/files/../other",
      "orgs/north/files//x",
      "orgs/north/internal/a",
      "orgs/north/files/",
    ]) {
      assert.isFalse(allowedFilePath("north", key, false, true));
    }
  }),
);

it.effect(
  "reuses completed registry grants and resolves mixed address features after a rejected grant",
  () =>
    Effect.gen(function* () {
      let grants = 0;
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const authorize = request.method === "POST";
          const rejected = !authorize && request.headers.authorization === "Bearer grant-1";
          const body = authorize
            ? { access_token: "grant-" + ++grants, expires_in: 3600 }
            : request.url.endsWith("/address")
              ? {
                  features: [
                    {
                      id: "unrelated",
                      properties: { registerenhetsreferens: { typ: "Samfällighet" } },
                    },
                    {
                      id: "address",
                      properties: {
                        registerenhetsreferens: {
                          typ: "Fastighet",
                          objektidentitet: "id",
                          beteckning: "Test 1:2",
                        },
                      },
                    },
                  ],
                }
              : [{ adress: "Test", objektidentitet: "address" }];
          return HttpClientResponse.fromWeb(
            request,
            Response.json(body, { status: rejected ? 401 : 200 }),
          );
        }),
      );
      const registry = yield* makeRegistry({
        apps: new Set(["app_north"]),
        production: false,
        id: Redacted.make("test"),
        secret: Redacted.make("test"),
      });
      const lookup = registry.lookup({ operation: "lookup", kind: "address", query: "Test" });
      const short = yield* registry
        .lookup({ operation: "lookup", kind: "address", query: ",,,", id: "address" })
        .pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      assert.strictEqual(short, "Selection outside search results");
      assert.strictEqual(grants, 0);
      const [suggestions, parcel] = yield* Effect.all([
        lookup,
        registry.lookup({ operation: "lookup", kind: "address", query: "Test", id: "address" }),
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client));
      assert.deepEqual(suggestions, { items: [{ id: "address", label: "Test" }] });
      assert.deepEqual(parcel, { id: "id", property: "Test 1:2", address: "Test" });
      assert.strictEqual(grants, 2);
    }),
);

it.effect("only a current workspace member can forward MCP to the assigned company", () =>
  Effect.gen(function* () {
    const key = Redacted.make("test-key");
    const who = { orgId: "north", userId: "alice" };
    const traceparent = "00-abc123abc123abc123abc123abc123ab-1234567890abcdef-01";
    const now = yield* Clock.currentTimeMillis;
    const token = yield* workspaceToken(key, who, now);
    let member = true;
    const resource = "https://executor.example/mcp?connection=north";
    const seen: string[] = [];
    const client = HttpClient.make((req) =>
      Effect.sync(() => {
        seen.push(
          req.url,
          req.headers.authorization ?? "",
          req.headers["mcp-session-id"] ?? "",
          req.headers.cookie ?? "",
          req.headers.traceparent ?? "",
        );
        return HttpClientResponse.fromWeb(
          req,
          new Response("ok", { headers: { "set-cookie": "private", "mcp-session-id": "server" } }),
        );
      }),
    );
    const run = (auth: string) =>
      workspaceMcp(
        key,
        ({ userId, orgId }) =>
          Effect.succeed(member && userId === "alice" && orgId === "north" ? "member" : null),
        (org) => Effect.succeed(org === "north" ? { resource, access: "scoped" } : null),
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://policy.example/v1/executor/mcp?connection=south", {
              method: "POST",
              headers: {
                authorization: "Bearer " + auth,
                "mcp-session-id": "client",
                cookie: "other",
                traceparent,
              },
              body: "{}",
            }),
          ),
        ),
      );
    const res = yield* run(token);
    assert.equal(res.status, 200);
    assert.equal(res.headers["mcp-session-id"], "server");
    assert.isUndefined(res.headers["set-cookie"]);
    assert.equal((yield* run(yield* signPolicyReadToken(key, who))).status, 403);
    assert.equal((yield* run(yield* workspaceToken(key, who, now - 1800000))).status, 403);
    member = false;
    assert.equal((yield* run(token)).status, 403);
    assert.deepEqual(seen, [resource, "Bearer scoped", "client", "", traceparent]);
  }),
);
