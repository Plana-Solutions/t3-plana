import { SecretReference } from "@t3tools/contracts";
import { PgClient } from "@effect/sql-pg/PgClient";
import { PGlite } from "@electric-sql/pglite";
import { assert, describe, it } from "@effect/vitest";
import { pushSchema } from "drizzle-kit/api-postgres";
import { and, eq } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as PlanaCrypto from "./crypto.ts";
import { PlanaDb } from "./db.ts";
import {
  makePolicyRouterLayer,
  POLICY_ROUTER_CONFIG_OPTIONS,
  type PolicyHttpAuthConfig,
} from "./http.ts";
import { parseRedactedOrgTokens } from "./worker.ts";
import * as schema from "./persistence/schema.ts";
import * as PolicyService from "./service.ts";

const decodeSecretReference = Schema.decodeEffect(SecretReference);

const makeCryptoLayer = () =>
  PlanaCrypto.layerWebCrypto.pipe(
    Layer.provide(
      Layer.succeed(PlanaCrypto.PolicyKek, {
        kek: Redacted.make("test-master-kek-32-bytes-minimum-entropy"),
        keyVersion: 1,
      }),
    ),
  );

const makeMemoryAppLayer = () => {
  const cryptoLayer = makeCryptoLayer();
  return PolicyService.layer.pipe(
    Layer.provideMerge(PolicyService.layerMemoryRepository),
    Layer.provideMerge(cryptoLayer),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
};

const makePglitePgClient = (pg: PGlite) => {
  const lock = Semaphore.makeUnsafe(1);
  const runQuery = <T>(fn: () => Promise<T>) =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new PolicyService.PolicyStoreError({ operation: "pglite", cause }),
    });

  const unsafe = (sql: string, params?: ReadonlyArray<unknown>) => {
    const paramList = params ? [...params] : undefined;
    return {
      values: runQuery(() => pg.query(sql, paramList, { rowMode: "array" }).then((r) => r.rows)),
      withoutTransform: runQuery(() => pg.query(sql, paramList).then((r) => r.rows)),
      raw: runQuery(() => pg.query(sql, paramList)),
    };
  };

  return {
    unsafe,
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      lock.withPermits(1)(
        Effect.acquireUseRelease(
          runQuery(() => pg.exec("BEGIN")),
          () => effect,
          (_, exit) =>
            Exit.isSuccess(exit)
              ? runQuery(() => pg.exec("COMMIT")).pipe(Effect.orDie)
              : runQuery(() => pg.exec("ROLLBACK")).pipe(Effect.ignore),
        ),
      ),
  } as unknown as PgClient;
};

const makePgliteDbLayer = Effect.gen(function* () {
  const pg = yield* Effect.acquireRelease(
    Effect.promise(() => PGlite.create()),
    (client) => Effect.promise(() => (client.closed ? Promise.resolve() : client.close())),
  );
  yield* Effect.promise(async () => {
    const pushed = await pushSchema(
      schema as unknown as Record<string, unknown>,
      drizzlePglite({ client: pg }),
    );
    await pushed.apply();
  });
  const pgClient = makePglitePgClient(pg);
  const db = yield* PgDrizzle.makeWithDefaults().pipe(Effect.provideService(PgClient, pgClient));
  return { pg, db };
});

const makePgliteAppLayer = (db: PlanaDb["Service"]) => {
  const cryptoLayer = makeCryptoLayer();
  return PolicyService.layer.pipe(
    Layer.provideMerge(
      PolicyService.layerPostgresRepository.pipe(Layer.provide(Layer.succeed(PlanaDb, db))),
    ),
    Layer.provideMerge(cryptoLayer),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
};

const makeTestHttpApp = (
  auth: PolicyHttpAuthConfig,
  appLayer: ReturnType<typeof makeMemoryAppLayer>,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        makePolicyRouterLayer(auth).pipe(Layer.provide([HttpServer.layerServices, appLayer])),
        { disableLogger: true, routerConfig: POLICY_ROUTER_CONFIG_OPTIONS },
      ),
    ),
    (app) => Effect.promise(() => app.dispose()),
  );

const sendWebRequest = (
  handler: (request: Request) => Promise<Response>,
  input: {
    readonly method: string;
    readonly url: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  },
) =>
  Effect.promise(() =>
    handler(
      new Request(`https://policy.plana.local${input.url}`, {
        method: input.method,
        headers: {
          ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
          ...input.headers,
        },
        ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
      }),
    ),
  );

describe("PolicyControlPlane", () => {
  it.effect("validates policies and resolves the 5-layer cascade per user", () =>
    Effect.gen(function* () {
      const plane = yield* PolicyService.PolicyControlPlane;

      const saved = yield* plane.putOrgPolicy({
        orgId: "acme",
        actor: "minoo@plana.se",
        document: {
          schemaVersion: 1,
          organization: "Acme Fastigheter",
          ui: { shell: "plana", hidden: ["git", "dev", "modelPicker"] },
          clientSettings: {
            toolCallVisibility: { value: "zen", locked: false },
            language: { value: "sv", locked: true },
          },
        },
      });
      assert.equal(saved.version, 1);

      const repeated = yield* Effect.exit(
        plane.putOrgPolicy({
          orgId: "acme",
          actor: "minoo@plana.se",
          document: {
            schemaVersion: 1,
            organization: "Acme Fastigheter",
            limits: {
              providers: {
                instances: {
                  claudeAgent: {
                    locked: true,
                    environment: [
                      { name: "HTTPS_PROXY", value: "http://one" },
                      { name: "HTTPS_PROXY", value: "http://two" },
                    ],
                  },
                },
              },
            },
          },
        }),
      );
      assert.isTrue(Exit.isFailure(repeated));

      yield* plane.putUserSettings({
        orgId: "acme",
        userId: "anna@acme.se",
        actor: "anna@acme.se",
        settings: {
          toolCallVisibility: "hideSuccessful",
          language: "en",
        },
      });

      const effective = yield* plane.getEffectiveConfig("acme", "anna@acme.se");
      assert.equal(effective.shell, "plana");
      assert.deepEqual(effective.hiddenSurfaces, ["git", "dev", "modelPicker"]);
      // Unlocked org default yields to user override; locked org setting wins.
      assert.equal(effective.clientSettings.toolCallVisibility, "hideSuccessful");
      assert.equal(effective.origins.toolCallVisibility?.origin, "user");
      assert.equal(effective.clientSettings.language, "sv");
      assert.equal(effective.origins.language?.origin, "org_locked");
      assert.isTrue(effective.origins.language?.locked);

      const legacy = yield* plane.putUserSettings({
        orgId: "acme",
        userId: "bo@acme.se",
        actor: "bo@acme.se",
        settings: { confirmQuit: false },
      });
      assert.deepEqual(legacy, { confirmQuit: "direct" });
      const legacyEffective = yield* plane.getEffectiveConfig("acme", "bo@acme.se");
      assert.equal(legacyEffective.clientSettings.confirmQuit, "direct");

      // Invalid client setting key is rejected before saving.
      yield* plane
        .putOrgPolicy({
          orgId: "acme",
          actor: "minoo@plana.se",
          document: {
            schemaVersion: 1,
            organization: "Acme",
            clientSettings: { unknownClientKey: { value: true, locked: false } },
          },
        })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(makeMemoryAppLayer())),
  );

  it.effect("HttpApi enforces auth, CORS, validation, and 304 Not Modified on matching ETag", () =>
    Effect.gen(function* () {
      const appLayer = makeMemoryAppLayer();
      const auth: PolicyHttpAuthConfig = {
        adminToken: Redacted.make("admin-secret"),
        readToken: Redacted.make("read-secret"),
        orgTokens: {
          acme: {
            read: Redacted.make("acme-read-secret"),
            admin: Redacted.make("acme-admin-secret"),
          },
        },
        allowedOrigins: ["https://app.plana.se"],
      };
      const app = yield* makeTestHttpApp(auth, appLayer);

      const health = yield* sendWebRequest(app.handler, { method: "GET", url: "/health" });
      assert.equal(health.status, 200);
      assert.deepEqual(yield* Effect.promise(() => health.json()), { ok: true });

      const preflight = yield* sendWebRequest(app.handler, {
        method: "OPTIONS",
        url: "/v1/orgs/acme/policy",
        headers: { origin: "https://app.plana.se" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.plana.se");

      const unauth = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/acme/policy",
      });
      assert.equal(unauth.status, 401);

      const missingPolicy = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer read-secret" },
      });
      assert.equal(missingPolicy.status, 404);

      const put = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret", "x-actor": "minoo@plana.se" },
        body: {
          schemaVersion: 1,
          organization: "Acme Fastigheter",
          ui: { shell: "plana", hidden: ["git", "dev"] },
        },
      });
      assert.equal(put.status, 200);
      const etag = put.headers.get("etag");
      assert.isString(etag);
      assert.equal(put.headers.get("x-policy-version"), "1");

      const getFresh = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-read-secret", origin: "https://app.plana.se" },
      });
      assert.equal(getFresh.status, 200);
      assert.equal(getFresh.headers.get("access-control-allow-origin"), "https://app.plana.se");

      const crossOrgDenied = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/other-org/policy",
        headers: { authorization: "Bearer acme-read-secret", origin: "https://evil.example" },
      });
      assert.equal(crossOrgDenied.status, 403);
      assert.isNull(crossOrgDenied.headers.get("access-control-allow-origin"));

      const malformedPath = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/%E0%A4%A/policy",
        headers: { authorization: "Bearer admin-secret" },
      });
      assert.equal(malformedPath.status, 400);

      const getCached = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer read-secret", "if-none-match": etag! },
      });
      assert.equal(getCached.status, 304);
      assert.equal(getCached.headers.get("etag"), etag);

      const readTokenCannotWrite = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer read-secret" },
        body: { schemaVersion: 1, organization: "Acme" },
      });
      assert.equal(readTokenCannotWrite.status, 403);

      const badNestedClientSetting = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          clientSettings: { "speechPostProcessingPrompt.typoKey": { value: "x", locked: true } },
        },
      });
      assert.equal(badNestedClientSetting.status, 400);

      const badSecretMissingValue = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/secrets",
        headers: { authorization: "Bearer admin-secret" },
        body: { name: "API_KEY", kind: "encrypted" },
      });
      assert.equal(badSecretMissingValue.status, 400);

      const badSecretBlankUserId = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/secrets?userId=%20",
        headers: { authorization: "Bearer admin-secret" },
        body: { name: "API_KEY", kind: "encrypted", value: "abc" },
      });
      assert.equal(badSecretBlankUserId.status, 400);

      const badNestedServerSetting = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { "storageCleanup.typo": { value: 7, locked: true } },
        },
      });
      assert.equal(badNestedServerSetting.status, 400);

      const unmanageableServerSetting = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { projectSettingsOverrides: { value: {}, locked: true } },
        },
      });
      assert.equal(unmanageableServerSetting.status, 400);

      const unheldOverridePair = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { "storageCleanup.worktree": { value: { maxAgeDays: 7 }, locked: true } },
        },
      });
      assert.equal(unheldOverridePair.status, 400);

      const plaintextSourceControlToken = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: {
            "sourceControlHosts.github": {
              value: { tokens: { "github.com": "ghp_plaintext" } },
              locked: true,
            },
          },
        },
      });
      assert.equal(plaintextSourceControlToken.status, 400);

      const staleWrite = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: {
          authorization: "Bearer admin-secret",
          "if-match": '"stale-etag"',
          origin: "https://app.plana.se",
        },
        body: { schemaVersion: 1, organization: "Acme Stale" },
      });
      assert.equal(staleWrite.status, 412);
      assert.equal(staleWrite.headers.get("access-control-allow-origin"), "https://app.plana.se");

      const matchingWrite = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret", "if-match": etag! },
        body: { schemaVersion: 1, organization: "Acme Fresh" },
      });
      assert.equal(matchingWrite.status, 200);
      assert.equal(matchingWrite.headers.get("x-policy-version"), "2");

      const notFoundRoute = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/does-not-exist",
      });
      assert.equal(notFoundRoute.status, 404);
    }).pipe(Effect.scoped),
  );
});

describe("PolicyControlPlane Postgres repository (PGlite)", () => {
  it.effect(
    "persists policies, enforces ETag concurrency in SQL transactions, and records audit log",
    () =>
      Effect.gen(function* () {
        const { db } = yield* makePgliteDbLayer;
        const appLayer = makePgliteAppLayer(db);

        yield* Effect.gen(function* () {
          const plane = yield* PolicyService.PolicyControlPlane;
          yield* plane.healthCheck();

          assert.isNull(yield* plane.getOrgPolicy("acme"));

          // Create only succeeds when expectedEtag is null and no row exists yet.
          const v1 = yield* plane.putOrgPolicy({
            orgId: "acme",
            actor: "minoo@plana.se",
            expectedEtag: null,
            document: {
              schemaVersion: 1,
              organization: "Acme Fastigheter",
              ui: { shell: "plana", hidden: ["git", "dev"] },
              clientSettings: {
                language: { value: "sv", locked: true },
                toolCallVisibility: { value: "zen", locked: false },
              },
            },
          });
          assert.equal(v1.version, 1);

          // Concurrent create (expectedEtag: null) conflicts cleanly.
          const duplicateCreate = yield* Effect.flip(
            plane.putOrgPolicy({
              orgId: "acme",
              actor: "other@plana.se",
              expectedEtag: null,
              document: { schemaVersion: 1, organization: "Race" },
            }),
          );
          assert.instanceOf(duplicateCreate, PolicyService.PolicyConflictError);

          // Stale If-Match conflicts cleanly without incrementing version or writing audit rows.
          const staleUpdate = yield* Effect.flip(
            plane.putOrgPolicy({
              orgId: "acme",
              actor: "other@plana.se",
              expectedEtag: '"wrong-etag"',
              document: { schemaVersion: 1, organization: "Stale" },
            }),
          );
          assert.instanceOf(staleUpdate, PolicyService.PolicyConflictError);

          // Matching ETag updates atomically to v2.
          const v2 = yield* plane.putOrgPolicy({
            orgId: "acme",
            actor: "minoo@plana.se",
            expectedEtag: v1.etag,
            document: {
              schemaVersion: 1,
              organization: "Acme Fastigheter AB",
              ui: { shell: "plana", hidden: ["git"] },
              clientSettings: {
                language: { value: "sv", locked: true },
                toolCallVisibility: { value: "zen", locked: false },
              },
            },
          });
          assert.equal(v2.version, 2);
          assert.notEqual(v2.etag, v1.etag);

          yield* plane.putUserSettings({
            orgId: "acme",
            userId: "anna@acme.se",
            actor: "anna@acme.se",
            settings: { toolCallVisibility: "hideSuccessful", language: "en" },
          });

          const effective = yield* plane.getEffectiveConfig("acme", "anna@acme.se");
          assert.equal(effective.policyVersion, 2);
          assert.equal(effective.clientSettings.toolCallVisibility, "hideSuccessful");
          assert.equal(effective.clientSettings.language, "sv");
          assert.isTrue(effective.origins.language?.locked);

          const audit = yield* plane.listAuditLog("acme");
          assert.lengthOf(audit, 3);
          assert.deepEqual(audit.map((entry) => entry.action).toSorted(), [
            "create",
            "update",
            "update",
          ]);
        }).pipe(Effect.provide(appLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "envelope-encrypts secrets in Postgres without exposing plaintext in DB, metadata, or audit",
    () =>
      Effect.gen(function* () {
        const { db } = yield* makePgliteDbLayer;
        const appLayer = makePgliteAppLayer(db);

        yield* Effect.gen(function* () {
          const plane = yield* PolicyService.PolicyControlPlane;
          const cryptoService = yield* PlanaCrypto.PlanaCrypto;
          const secretValue = "sk-live-super-secret-value-999";

          const created = yield* plane.putSecret({
            orgId: "acme",
            name: "OPENAI_API_KEY",
            kind: "encrypted",
            value: Redacted.make(secretValue),
            actor: "minoo@plana.se",
          });
          assert.equal(created.kind, "encrypted");
          assert.isNull(created.userId);

          const userRef = yield* plane.putSecret({
            orgId: "acme",
            userId: "anna@acme.se",
            name: "GITHUB_TOKEN",
            kind: "reference",
            providerRef: yield* decodeSecretReference({
              provider: "1password",
              reference: "op://Engineering/GitHub/token",
            }),
            actor: "anna@acme.se",
          });
          assert.equal(userRef.kind, "reference");
          assert.equal(userRef.userId, "anna@acme.se");

          // Verify stored DB row contains ciphertext (not plaintext) and decrypts with exact AAD.
          const rows = yield* db
            .select()
            .from(schema.scopedSecrets)
            .where(
              and(
                eq(schema.scopedSecrets.orgId, "acme"),
                eq(schema.scopedSecrets.userId, ""),
                eq(schema.scopedSecrets.name, "OPENAI_API_KEY"),
              ),
            );
          assert.lengthOf(rows, 1);
          const storedRow = rows[0]!;
          assert.isString(storedRow.ciphertext);
          assert.isString(storedRow.iv);
          assert.notInclude(storedRow.ciphertext!, secretValue);

          const decrypted = yield* cryptoService.decryptSecret({
            ciphertext: storedRow.ciphertext!,
            iv: storedRow.iv!,
            aad: JSON.stringify(["plana:secret:v1", "acme", "", "OPENAI_API_KEY"]),
          });
          assert.equal(Redacted.value(decrypted), secretValue);

          // Rotate secret and verify ID is preserved while ciphertext/audit update.
          const rotatedValue = "sk-live-rotated-secret-111";
          const rotated = yield* plane.putSecret({
            orgId: "acme",
            name: "OPENAI_API_KEY",
            kind: "encrypted",
            value: Redacted.make(rotatedValue),
            actor: "minoo@plana.se",
          });
          assert.equal(rotated.id, created.id);

          const orgSecrets = yield* plane.listSecrets("acme");
          assert.lengthOf(orgSecrets, 1);
          assert.notInclude(JSON.stringify(orgSecrets), secretValue);
          assert.notInclude(JSON.stringify(orgSecrets), rotatedValue);

          const userSecrets = yield* plane.listSecrets("acme", "anna@acme.se");
          assert.lengthOf(userSecrets, 1);
          assert.equal(userSecrets[0]!.name, "GITHUB_TOKEN");

          assert.isTrue(
            yield* plane.deleteSecret({
              orgId: "acme",
              name: "OPENAI_API_KEY",
              actor: "minoo@plana.se",
            }),
          );
          assert.isFalse(
            yield* plane.deleteSecret({
              orgId: "acme",
              name: "OPENAI_API_KEY",
              actor: "minoo@plana.se",
            }),
          );

          const audit = yield* plane.listAuditLog("acme");
          assert.notInclude(JSON.stringify(audit), secretValue);
          assert.notInclude(JSON.stringify(audit), rotatedValue);
        }).pipe(Effect.provide(appLayer));
      }).pipe(Effect.scoped),
  );

  it.effect("HTTP routes work end-to-end against PGlite and report 503 when DB check fails", () =>
    Effect.gen(function* () {
      const { pg, db } = yield* makePgliteDbLayer;
      const appLayer = makePgliteAppLayer(db);
      const auth: PolicyHttpAuthConfig = {
        adminToken: Redacted.make("admin-secret"),
        allowedOrigins: ["https://app.plana.se"],
      };
      const app = yield* makeTestHttpApp(auth, appLayer);

      const healthOk = yield* sendWebRequest(app.handler, { method: "GET", url: "/health" });
      assert.equal(healthOk.status, 200);

      const putRes = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
        body: { schemaVersion: 1, organization: "Acme PG" },
      });
      assert.equal(putRes.status, 200);
      const etag = putRes.headers.get("etag")!;

      const cached = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret", "if-none-match": etag },
      });
      assert.equal(cached.status, 304);

      const putSecretRes = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: "/v1/orgs/acme/secrets",
        headers: { authorization: "Bearer admin-secret" },
        body: { name: "OPENAI_API_KEY", kind: "encrypted", value: "sk-test-123" },
      });
      assert.equal(putSecretRes.status, 200);

      const delSecretRes = yield* sendWebRequest(app.handler, {
        method: "DELETE",
        url: "/v1/orgs/acme/secrets?name=OPENAI_API_KEY",
        headers: { authorization: "Bearer admin-secret" },
      });
      assert.equal(delSecretRes.status, 200);
      assert.deepEqual(yield* Effect.promise(() => delSecretRes.json()), { removed: true });

      const auditRes = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: "/v1/orgs/acme/audit?limit=10",
        headers: { authorization: "Bearer admin-secret" },
      });
      assert.equal(auditRes.status, 200);
      const auditBody = (yield* Effect.promise(() => auditRes.json())) as {
        entries: ReadonlyArray<unknown>;
      };
      assert.lengthOf(auditBody.entries, 3);

      // Closing PGlite simulates DB outage and verifies /health returns 503.
      yield* Effect.promise(() => pg.close());
      const healthFail = yield* sendWebRequest(app.handler, { method: "GET", url: "/health" });
      assert.equal(healthFail.status, 503);
      const failedHealth = yield* PolicyService.PolicyControlPlane.use((p) => p.healthCheck()).pipe(
        Effect.provide(appLayer),
        Effect.flip,
      );
      assert.instanceOf(failedHealth, PolicyService.PolicyStoreError);
    }).pipe(Effect.scoped),
  );

  it.effect("accepts orgId and userId path params longer than 100 characters", () =>
    Effect.gen(function* () {
      const app = yield* makeTestHttpApp(
        { adminToken: Redacted.make("admin-secret") },
        makeMemoryAppLayer(),
      );
      const longOrgId = `org-${"a".repeat(120)}`;
      const longUserId = `user-${"u".repeat(180)}`;

      const putPolicy = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: `/v1/orgs/${longOrgId}/policy`,
        headers: { authorization: "Bearer admin-secret" },
        body: { schemaVersion: 1, organization: "Long Org" },
      });
      assert.equal(putPolicy.status, 200);

      const putUser = yield* sendWebRequest(app.handler, {
        method: "PUT",
        url: `/v1/orgs/${longOrgId}/users/${longUserId}/settings`,
        headers: { authorization: "Bearer admin-secret" },
        body: { language: "sv" },
      });
      assert.equal(putUser.status, 200);

      const effective = yield* sendWebRequest(app.handler, {
        method: "GET",
        url: `/v1/orgs/${longOrgId}/effective/${longUserId}`,
        headers: { authorization: "Bearer admin-secret" },
      });
      assert.equal(effective.status, 200);

      // Also verify the Cloudflare Worker `HttpRouter.toHttpEffect` wiring with outer `RouterConfig`.
      const httpEffect = yield* makePolicyRouterLayer({
        adminToken: Redacted.make("admin-secret"),
      }).pipe(
        Layer.provide([HttpServer.layerServices, makeMemoryAppLayer()]),
        HttpRouter.toHttpEffect,
        Effect.provideService(HttpRouter.RouterConfig, POLICY_ROUTER_CONFIG_OPTIONS),
      );
      const workerResponse = yield* httpEffect.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`https://policy.example/v1/orgs/${longOrgId}/policy`, {
              method: "PUT",
              headers: {
                authorization: "Bearer admin-secret",
                "content-type": "application/json",
              },
              body: JSON.stringify({ schemaVersion: 1, organization: "Worker Long Org" }),
            }),
          ),
        ),
      );
      assert.equal(workerResponse.status, 200);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "parseRedactedOrgTokens handles empty, malformed, and partial org token JSON safely",
    () =>
      Effect.gen(function* () {
        assert.isUndefined(yield* parseRedactedOrgTokens(Option.none()));
        assert.isUndefined(yield* parseRedactedOrgTokens(Option.some(Redacted.make("   "))));
        assert.isUndefined(yield* parseRedactedOrgTokens(Option.some(Redacted.make("{not-json"))));
        assert.isUndefined(yield* parseRedactedOrgTokens(Option.some(Redacted.make("[]"))));

        const parsed = yield* parseRedactedOrgTokens(
          Option.some(
            Redacted.make(
              JSON.stringify({
                acme: { read: "  ", admin: " admin-tok " },
                beta: { read: "read-tok" },
              }),
            ),
          ),
        );
        assert.isDefined(parsed);
        assert.isUndefined(parsed?.acme?.read);
        assert.equal(Redacted.value(parsed!.acme!.admin!), "admin-tok");
        assert.equal(Redacted.value(parsed!.beta!.read!), "read-tok");
        assert.isUndefined(parsed?.beta?.admin);
      }),
  );
});
