import { orgPolicyProblem } from "@t3tools/client-runtime/org-policy";
import { assert, it } from "@effect/vitest";
import {
  agentTraceRevisionFor,
  allowsTraceRevision,
  EnvironmentId,
  ProviderDriverKind,
  type AuditLogEntry,
  type StoredOrgPolicy,
} from "@t3tools/contracts";
import { TraceDriver } from "@t3tools/contracts/sandbox";
import { agentTraceId, hashTelemetryId, planaOrganizationId } from "@t3tools/shared/telemetryId";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as AgentTraces from "./agentTraces.ts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as TestClock from "effect/testing/TestClock";
import { applyBraintrustPolicy, refreshProject, type Project } from "./braintrust.ts";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { applyAiGatewayPolicy, gatewayProfile } from "./aiGateway.ts";
import { checkPolicy } from "./policyRollout.ts";
import { PlanaTokenRejected } from "./auth/planaToken.ts";
import type { OrgRole } from "@t3tools/shared/planaRoles";
import * as PolicyHttp from "./http.ts";
import * as OrgPolicyObject from "./orgPolicyObject.ts";
import { signProjectFilesToken } from "./projectFiles.ts";
import { uploadOriginal } from "./provisioning/parent.ts";
import { signSandboxBackupToken } from "./sandboxBackup.ts";
import {
  PolicyControlPlane,
  PolicyStorage,
  computePolicyEtag,
  layer as policyLayer,
} from "./service.ts";
import { applyPlanaReadOverlay, executorOverlayForOrg } from "./worker.ts";

/** Thin in-memory `PolicyStorage` fake so tests exercise `service.ts` persistence/CAS/ETag logic directly. */
const layerFakePolicyStorage = () => {
  const policies = new Map<string, StoredOrgPolicy>();
  const audit: Array<AuditLogEntry> = [];
  return {
    policies,
    audit,
    layer: Layer.succeed(
      PolicyStorage,
      PolicyStorage.of({
        getPolicy: (orgId) =>
          Effect.succeed({ policy: policies.get(orgId) ?? null, runtime: null }),
        writePolicyAndAudit: ({
          orgId,
          expectedEtag,
          startingEtag,
          etag,
          document,
          actor,
          timestamp,
          auditId,
        }) =>
          Effect.sync(() => {
            const existing = policies.get(orgId) ?? null;
            if (expectedEtag === "*") {
              if (existing === null) return { _tag: "conflict" as const };
            } else if (expectedEtag === null) {
              if (existing !== null) return { _tag: "conflict" as const };
            } else if (typeof expectedEtag === "string") {
              const currentEtag = existing === null ? startingEtag : existing.etag;
              if (currentEtag !== expectedEtag) return { _tag: "conflict" as const };
            }
            const nextPolicy: StoredOrgPolicy = {
              orgId,
              version: (existing?.version ?? 0) + 1,
              etag,
              document,
              updatedBy: actor,
              updatedAt: timestamp,
            };
            policies.set(orgId, nextPolicy);
            audit.unshift({
              id: auditId,
              orgId,
              scope: "org_policy",
              action: existing === null ? "create" : "update",
              key: "policy",
              actor,
              summary: `Updated org policy to v${nextPolicy.version} (${document.organization}).`,
              createdAt: timestamp,
            });
            return { _tag: "ok" as const, policy: nextPolicy };
          }),
        listAuditLog: (orgId, limit) =>
          Effect.sync(() => audit.filter((entry) => entry.orgId === orgId).slice(0, limit)),
      }),
    ),
  };
};

const makeTestLayer = () => {
  const fake = layerFakePolicyStorage();
  return {
    ...fake,
    layer: policyLayer.pipe(Layer.provide(fake.layer)),
  };
};

const makePlanaVerifier =
  (tokens: Record<string, { userId: string; orgId: string | null; orgRole: OrgRole | null }>) =>
  (token: string) => {
    const claims = tokens[token];
    return claims !== undefined
      ? Effect.succeed(claims)
      : Effect.fail(new PlanaTokenRejected({ cause: "test" }));
  };

it.effect("validates org policies", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    yield* Effect.gen(function* () {
      const plane = yield* PolicyControlPlane;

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
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "GET is read-only (version 0 without storage writes), enforces auth, and returns 304 on matching ETag",
  () =>
    Effect.gen(function* () {
      const { layer, policies, audit } = makeTestLayer();
      const policySigningKey = Redacted.make("policy-hmac-signing-key");
      const newOrgReadToken = yield* signPolicyReadToken(policySigningKey, {
        orgId: "new-org",
        userId: "user_new",
      });
      const acmeReadToken = yield* signPolicyReadToken(policySigningKey, {
        orgId: "acme",
        userId: "user_acme",
      });
      const backupKey = Redacted.make("backup-hmac-secret");
      const auth: PolicyHttp.PolicyHttpAuthConfig = {
        verifyPlanaToken: makePlanaVerifier({
          "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "admin" },
          "missing-admin-jwt": {
            userId: "user_missing",
            orgId: "missing-org",
            orgRole: "admin",
          },
        }),
        policySigningKey,
        backup: {
          tokenKey: backupKey,
          getParentCredentials: Effect.succeed({
            endpoint: "https://acct.eu.r2.cloudflarestorage.com",
            bucketName: "plana-sandbox-backups",
            region: "auto",
            accessKeyId: "r2-key-id",
            secretAccessKey: "r2-secret",
          }),
        },
      };
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
            { disableLogger: true },
          ),
        ),
        ({ dispose }) => Effect.promise(dispose),
      );

      const runRequest = (input: {
        method: string;
        url: string;
        headers?: Record<string, string>;
        body?: unknown;
      }) =>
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

      yield* checkPolicy("https://policy.plana.local").pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
          handler(new Request(input, init)),
        ),
      );
      const unauth = yield* runRequest({ method: "GET", url: "/v1/orgs/acme/policy" });
      assert.equal(unauth.status, 401);

      // Raw signing key must never be accepted directly as a bearer token, and org-scoped HMAC tokens cannot cross tenants.
      const rawKeyRejected = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/new-org/policy",
        headers: { authorization: "Bearer policy-hmac-signing-key" },
      });
      assert.equal(rawKeyRejected.status, 401);
      const crossOrgRejected = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${newOrgReadToken}` },
      });
      assert.equal(crossOrgRejected.status, 403);

      // Pure read-only GET on uninitialized org returns STARTING_ORG_POLICY with version 0 and writes nothing.
      const started = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/new-org/policy",
        headers: { authorization: `Bearer ${newOrgReadToken}` },
      });
      assert.equal(started.status, 200);
      assert.equal(started.headers.get("x-policy-version"), "0");
      assert.deepEqual(yield* Effect.promise(() => started.json()), STARTING_ORG_POLICY);
      assert.isFalse(policies.has("new-org"));
      assert.deepEqual(audit, []);

      const startedAgain = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/new-org/policy",
        headers: { authorization: `Bearer ${newOrgReadToken}` },
      });
      assert.equal(startedAgain.headers.get("etag"), started.headers.get("etag"));
      assert.equal(startedAgain.headers.get("x-policy-version"), "0");

      // Admin reads version 0 policy and saves using its ETag; first PUT persists version 1.
      const acmeRead0 = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(acmeRead0.status, 200);
      assert.equal(acmeRead0.headers.get("x-policy-version"), "0");
      const startingEtag = acmeRead0.headers.get("etag")!;
      assert.equal(startingEtag, yield* computePolicyEtag(STARTING_ORG_POLICY));

      const document = {
        schemaVersion: 1,
        organization: "Acme Fastigheter",
        ui: { shell: "plana", hidden: ["git", "dev"] },
      };
      const put = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: {
          authorization: "Bearer acme-admin-jwt",
          "if-match": startingEtag,
          "x-actor": "minoo@plana.se",
        },
        body: document,
      });
      assert.equal(put.status, 200);
      const etag = put.headers.get("etag");
      assert.isString(etag);
      assert.equal(put.headers.get("x-policy-version"), "1");

      const preflight = yield* runRequest({
        method: "OPTIONS",
        url: "/v1/orgs/acme/policy",
        headers: {
          origin: "https://app.plana.se",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization,b3,traceparent,x-actor",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
      const allowedHeaders = (preflight.headers.get("access-control-allow-headers") ?? "")
        .toLowerCase()
        .split(",")
        .map((header) => header.trim());
      assert.includeMembers(allowedHeaders, ["authorization", "b3", "traceparent", "x-actor"]);

      const getFresh = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeReadToken}`, origin: "https://app.plana.se" },
      });
      assert.equal(getFresh.status, 200);
      assert.equal(getFresh.headers.get("etag"), etag);
      assert.equal(getFresh.headers.get("x-policy-version"), "1");
      assert.equal(getFresh.headers.get("cache-control"), "private, no-store");
      assert.equal(getFresh.headers.get("access-control-allow-origin"), "*");
      assert.include(getFresh.headers.get("access-control-expose-headers") ?? "", "etag");
      assert.deepEqual(yield* Effect.promise(() => getFresh.json()), document);

      const crossOrgDenied = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/other-org/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(crossOrgDenied.status, 403);

      const malformedPath = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/%20/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(malformedPath.status, 400);

      const getCached = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeReadToken}`, "if-none-match": etag! },
      });
      assert.equal(getCached.status, 304);
      assert.equal(getCached.headers.get("etag"), etag);

      // Internal shared secret is strictly read-only: cannot PUT policy or read audit log.
      const internalCannotWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeReadToken}` },
        body: { schemaVersion: 1, organization: "Acme" },
      });
      assert.equal(internalCannotWrite.status, 403);
      const internalCannotReadAudit = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/audit",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      assert.equal(internalCannotReadAudit.status, 403);

      const badNestedClientSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          clientSettings: { "speechPostProcessingPrompt.typoKey": { value: "x", locked: true } },
        },
      });
      assert.equal(badNestedClientSetting.status, 400);

      const badNestedServerSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { "storageCleanup.typo": { value: 7, locked: true } },
        },
      });
      assert.equal(badNestedServerSetting.status, 400);

      const unmanageableServerSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { projectSettingsOverrides: { value: {}, locked: true } },
        },
      });
      assert.equal(unmanageableServerSetting.status, 400);

      const unsupportedPin = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          limits: {
            providers: {
              instances: { claudeAgent: { locked: true, authMethod: "agent-platform" } },
            },
          },
        },
      });
      assert.equal(unsupportedPin.status, 400);

      // Sandboxes reject a policy holding a credential, so the service must too.
      const credentialSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: {
            providerInstances: {
              value: { gemini: { driver: "antigravity", config: { apiKey: "corp-key" } } },
              locked: true,
            },
          },
        },
      });
      assert.equal(credentialSetting.status, 400);

      const unheldOverridePair = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { "storageCleanup.worktree": { value: { maxAgeDays: 7 }, locked: true } },
        },
      });
      assert.equal(unheldOverridePair.status, 400);

      const plaintextSourceControlToken = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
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

      for (const tag of ['"stale-etag"', "", "W/", "W/*"]) {
        const staleWrite = yield* runRequest({
          method: "PUT",
          url: "/v1/orgs/acme/policy",
          headers: {
            authorization: "Bearer acme-admin-jwt",
            "if-match": tag,
          },
          body: { schemaVersion: 1, organization: "Acme Stale" },
        });
        assert.equal(staleWrite.status, 412);
      }

      const ifMatchStarMissing = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/missing-org/policy",
        headers: { authorization: "Bearer missing-admin-jwt", "if-match": "*" },
        body: { schemaVersion: 1, organization: "Missing" },
      });
      assert.equal(ifMatchStarMissing.status, 412);

      const ifMatchStarExisting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt", "if-match": "*" },
        body: { schemaVersion: 1, organization: "Acme Exists" },
      });
      assert.equal(ifMatchStarExisting.status, 200);
      const updatedEtag = ifMatchStarExisting.headers.get("etag")!;

      const matchingWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        // Weak, the way a browser sends back a tag Cloudflare weakened when compressing.
        headers: { authorization: "Bearer acme-admin-jwt", "if-match": `W/${updatedEtag}` },
        body: { schemaVersion: 1, organization: "Acme Fresh" },
      });
      assert.equal(matchingWrite.status, 200);

      // Sandbox backup credentials route on PlanaPolicyApi.
      const backupUnauth = yield* runRequest({
        method: "GET",
        url: "/v1/sandbox-backup-credentials",
      });
      assert.equal(backupUnauth.status, 403);

      const envId = EnvironmentId.make("env-0123456789abcdef01234567");
      const backupToken = yield* signSandboxBackupToken(backupKey, envId);
      const backupOk = yield* runRequest({
        method: "GET",
        url: "/v1/sandbox-backup-credentials",
        headers: { authorization: backupToken },
      });
      assert.equal(backupOk.status, 200);
      assert.include(backupOk.headers.get("cache-control") ?? "", "no-store");
      const creds = (yield* Effect.promise(() => backupOk.json())) as Record<string, string>;
      assert.equal(creds.Bucket, "plana-sandbox-backups");
      assert.equal(creds.Prefix, `${envId}/`);
      assert.equal(creds.Endpoint, "https://acct.eu.r2.cloudflarestorage.com");
      assert.equal(creds.AccessKeyId, "r2-key-id");
      assert.isString(creds.Token);
      assert.isString(creds.SecretAccessKey);
    }),
);

it.effect("returns 503 for /v1/sandbox-backup-credentials when backups are not configured", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer({
            verifyPlanaToken: makePlanaVerifier({}),
          }).pipe(Layer.provide([layer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const res = yield* Effect.promise(() =>
      handler(new Request("https://policy.plana.local/v1/sandbox-backup-credentials")),
    );
    assert.equal(res.status, 503);
  }),
);

it.effect("only reuses an existing case upload when the stored selection matches", () =>
  Effect.gen(function* () {
    const parent = {
      orgId: "acme",
      endpoint: "https://example.eu.r2.cloudflarestorage.com",
      bucketName: "example",
      region: "auto" as const,
      accessKeyId: "example",
      secretAccessKey: "test",
    };
    const uploadId = "146a475c-0a12-45df-b136-223a8bf7b810";
    const upload = (stored: string) =>
      uploadOriginal(
        parent,
        "orgs/acme/files/Projects/draft/plan.pdf",
        null,
        "application/pdf",
        uploadId,
      ).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (_input, init) => {
          if (init?.method === "PUT") {
            const headers = new Headers(init.headers);
            assert.equal(headers.get("if-none-match"), "*");
            assert.equal(headers.get("x-amz-meta-upload-id"), uploadId);
            return new Response(null, { status: 412 });
          }
          assert.equal(init?.method, "HEAD");
          return new Response(null, { headers: { "x-amz-meta-upload-id": stored } });
        }),
      );
    assert.equal(yield* upload(uploadId), 201);
    assert.equal(yield* upload("different"), 409);
  }),
);

const projectFilesTokenKey = Redacted.make("backup-hmac-secret");
const projectFilesToken = signProjectFilesToken(projectFilesTokenKey, {
  environmentId: EnvironmentId.make("env-0123456789abcdef01234567"),
  orgId: "acme",
  userId: "user_acme",
});

const makeProjectFilesClient = Effect.fn(function* (
  resolveUserOrgRole?: PolicyHttp.PolicyHttpAuthConfig["resolveUserOrgRole"],
  {
    uploaded,
    resolve,
  }: {
    uploaded?: string[];
    resolve?: NonNullable<PolicyHttp.PolicyHttpAuthConfig["projectFiles"]>["resolve"];
  } = {},
) {
  const { layer } = makeTestLayer();
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        PolicyHttp.layer({
          verifyPlanaToken: makePlanaVerifier({
            admin: { userId: "user_acme", orgId: "acme", orgRole: "admin" },
            member: { userId: "user_acme", orgId: "acme", orgRole: "member" },
          }),
          resolveUserOrgRole,
          projectFiles: {
            tokenKey: projectFilesTokenKey,
            upload: (_orgId, key) =>
              Effect.sync(() => {
                uploaded?.push(key);
                return 201;
              }),
            ...(resolve ? { resolve } : {}),
            buckets: new Map([
              [
                "acme",
                Effect.succeed({
                  endpoint: "https://acct.eu.r2.cloudflarestorage.com",
                  bucketName: "plana-project-files",
                  region: "auto" as const,
                  accessKeyId: "r2-key-id",
                  secretAccessKey: "r2-secret",
                }),
              ],
            ]),
          },
        }).pipe(Layer.provide([layer, HttpServer.layerServices])),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  return (path: string, authorization?: string, uploadBytes?: number) =>
    Effect.promise(() =>
      handler(
        new Request(`https://policy.plana.local${path}`, {
          method: uploadBytes === undefined ? "GET" : "PUT",
          headers: {
            ...(authorization === undefined ? {} : { authorization }),
            ...(uploadBytes === undefined ? {} : { "content-length": String(uploadBytes) }),
          },
        }),
      ),
    );
});

it.effect(
  "restricts source uploads to current members and valid paths within their organization",
  () =>
    Effect.gen(function* () {
      const uploaded: string[] = [];
      let role: OrgRole | null = "owner";
      const request = yield* makeProjectFilesClient(() => Effect.sync(() => role), { uploaded });
      const put = (path: string, token = "admin", org = "acme", bytes = 0) =>
        request(`/v1/orgs/${org}/files?path=${encodeURIComponent(path)}`, `Bearer ${token}`, bytes);
      const path = "A\u030A/plan.pdf";
      assert.equal((yield* put(path, "invalid")).status, 401);
      assert.equal((yield* put(path, "admin", "other")).status, 403);
      assert.equal((yield* put(path, "member", "other")).status, 403);
      role = null;
      assert.equal((yield* put(path)).status, 403);
      role = "admin";
      for (const invalid of [
        "a/test.tmp",
        "a/test.PART",
        "../out",
        "a/.private",
        "a//b",
        "a\\b",
        "å".repeat(510),
      ]) {
        assert.equal((yield* put(invalid)).status, 400);
      }
      assert.equal((yield* put(path, "admin", "acme", 100_000_001)).status, 413);
      assert.deepEqual(uploaded, []);
      assert.equal((yield* put(path)).status, 201);
      role = "member";
      assert.equal((yield* put("employee.pdf", "member")).status, 201);
      role = null;
      assert.equal((yield* put("removed.pdf", "member")).status, 403);
      assert.deepEqual(uploaded, ["orgs/acme/files/Å/plan.pdf", "orgs/acme/files/employee.pdf"]);
    }),
);

it.effect("scopes /v1/project-files credentials to the token's org and project outputs", () =>
  Effect.gen(function* () {
    const get = yield* makeProjectFilesClient();
    const grantOf = (response: Response) =>
      Effect.promise(async () => {
        const creds = (await response.json()) as Record<string, string>;
        const jwt = atob(creds.Token!).slice("jwt/".length);
        const claims = JSON.parse(
          atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")),
        ) as { scope: string; paths: { prefixPaths: Array<string> } };
        return { bucket: creds.Bucket, prefix: creds.Prefix, scope: claims.scope, claims };
      });

    const token = yield* projectFilesToken;
    assert.equal((yield* get("/v1/project-files/r2-credentials")).status, 401);
    assert.equal((yield* get("/v1/project-files/r2-credentials", "Bearer forged")).status, 401);

    for (const [folder, scope] of [
      ["files", "object-read-only"],
      ["outputs", "object-read-write"],
    ]) {
      const grant = yield* grantOf(yield* get(`/v1/project-files/${folder}/r2-credentials`, token));
      assert.equal(grant.scope, scope);
      assert.deepEqual(grant.claims.paths.prefixPaths, [`orgs/acme/${folder}/`]);
    }
    const unmapped = yield* signProjectFilesToken(projectFilesTokenKey, {
      environmentId: EnvironmentId.make("env-0123456789abcdef01234567"),
      orgId: "unprovisioned",
      userId: "user_acme",
    });
    assert.equal((yield* get("/v1/project-files/r2-credentials", unmapped)).status, 403);
    const read = yield* get("/v1/project-files/r2-credentials", token);
    assert.equal(read.status, 200);
    assert.include(read.headers.get("cache-control") ?? "", "no-store");
    const readGrant = yield* grantOf(read);
    assert.equal(readGrant.bucket, "plana-project-files");
    assert.equal(readGrant.prefix, "orgs/acme/projects/");
    assert.equal(readGrant.scope, "object-read-only");
    assert.deepEqual(readGrant.claims.paths.prefixPaths, ["orgs/acme/projects/"]);

    const write = yield* get(
      "/v1/project-files/helgafjall/outputs/r2-credentials",
      `Bearer ${token}`,
    );
    assert.equal(write.status, 200);
    const writeGrant = yield* grantOf(write);
    assert.equal(writeGrant.prefix, "orgs/acme/projects/helgafjall/outputs/");
    assert.equal(writeGrant.scope, "object-read-write");

    assert.equal(
      (yield* get("/v1/project-files/Not_A_Slug/outputs/r2-credentials", token)).status,
      400,
    );
  }),
);

it.effect("denies /v1/project-files credentials once the sandbox owner leaves the org", () =>
  Effect.gen(function* () {
    const members = new Set(["user_acme:acme"]);
    const lookups: Array<string> = [];
    const get = yield* makeProjectFilesClient(({ userId, orgId }) =>
      Effect.sync(() => {
        lookups.push(`${userId}:${orgId}`);
        return members.has(`${userId}:${orgId}`) ? "member" : null;
      }),
    );
    const token = yield* projectFilesToken;
    const paths = [
      "/v1/project-files/r2-credentials",
      "/v1/project-files/files/r2-credentials",
      "/v1/project-files/outputs/r2-credentials",
      "/v1/project-files/helgafjall/outputs/r2-credentials",
    ];

    for (const path of paths) {
      assert.equal((yield* get(path, token)).status, 200);
    }
    members.delete("user_acme:acme");
    for (const path of paths) {
      const denied = yield* get(path, token);
      assert.equal(denied.status, 403);
      assert.equal(yield* Effect.promise(() => denied.text()), "not a member of this organization");
    }
    assert.deepEqual(lookups, Array(paths.length * 2).fill("user_acme:acme"));
  }),
);

it.effect(
  "overlays AI Gateway pins only for read callers without leaking tokens to org admins",
  () =>
    Effect.gen(function* () {
      const { layer } = makeTestLayer();
      let gatewayToken = "cf-aig-token-v1";
      const policySigningKey = Redacted.make("policy-hmac-signing-key");
      const acmeSandboxToken = yield* signPolicyReadToken(policySigningKey, {
        orgId: "acme",
        userId: "user_acme",
      });
      const auth: PolicyHttp.PolicyHttpAuthConfig = {
        verifyPlanaToken: makePlanaVerifier({
          "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "admin" },
        }),
        policySigningKey,
        overlayReadPolicy: ({ orgId, document, supportsLockedModel }) =>
          Effect.sync(() => ({
            reportingId: "a".repeat(64),
            document: applyAiGatewayPolicy(document, {
              accountId: "cf-acct-1",
              gatewayId: "plana-prod",
              gatewayToken,
              orgId,
              profile: gatewayProfile("prod"),
              claudeRoute: { kind: "gateway" },
              supportsLockedModel,
            }),
          })),
      };
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
            { disableLogger: true },
          ),
        ),
        ({ dispose }) => Effect.promise(dispose),
      );

      const runRequest = (input: {
        method: string;
        url: string;
        headers?: Record<string, string>;
        body?: unknown;
      }) =>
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

      // Admin reads the clean stored policy (no gateway token) and saves back with If-Match.
      const adminRead = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(adminRead.status, 200);
      const adminEtag = adminRead.headers.get("etag")!;
      const adminBody = yield* Effect.promise(() => adminRead.text());
      assert.notInclude(adminBody, gatewayToken);
      assert.deepEqual(JSON.parse(adminBody), STARTING_ORG_POLICY);

      // Sandbox read caller receives the overlaid AI Gateway routing and a distinct ETag.
      const sandboxRead = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeSandboxToken}` },
      });
      assert.equal(sandboxRead.status, 200);
      const sandboxEtagV1 = sandboxRead.headers.get("etag")!;
      assert.notEqual(sandboxEtagV1, adminEtag);
      const sandboxDoc = (yield* Effect.promise(() => sandboxRead.json())) as {
        limits?: {
          providers?: {
            instances?: {
              claudeAgent?: {
                locked?: boolean;
                environment?: ReadonlyArray<{ name: string; value: string; sensitive?: boolean }>;
              };
            };
          };
        };
      };
      const claudeEnv = sandboxDoc.limits?.providers?.instances?.claudeAgent?.environment;
      assert.equal(sandboxDoc.limits?.providers?.instances?.claudeAgent?.locked, true);
      const customHeaders = claudeEnv?.find((entry) => entry.name === "ANTHROPIC_CUSTOM_HEADERS");
      assert.equal(customHeaders?.sensitive, true);
      assert.include(customHeaders?.value ?? "", `cf-aig-authorization: Bearer ${gatewayToken}`);
      assert.include(
        customHeaders?.value ?? "",
        'cf-aig-metadata: {"orgId":"acme","environment":"prod","app":"t3","harness":"claude"}',
      );

      // Matching ETag returns 304 Not Modified.
      const cached = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeSandboxToken}`, "if-none-match": sandboxEtagV1 },
      });
      assert.equal(cached.status, 304);
      assert.equal(cached.headers.get("x-plana-reporting-id"), "a".repeat(64));

      // Rotating the gateway token busts the sandbox ETag so sandboxes fetch the new token.
      gatewayToken = "cf-aig-token-v2";
      const afterRotation = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeSandboxToken}`, "if-none-match": sandboxEtagV1 },
      });
      assert.equal(afterRotation.status, 200);
      assert.notEqual(afterRotation.headers.get("etag"), sandboxEtagV1);
      assert.include(yield* Effect.promise(() => afterRotation.text()), "cf-aig-token-v2");

      // Admin PUT with the original stored ETag still succeeds cleanly.
      const adminWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt", "if-match": adminEtag },
        body: { ...STARTING_ORG_POLICY, organization: "Acme Updated" },
      });
      assert.equal(adminWrite.status, 200);
    }),
);

it("applyPlanaReadOverlay injects the shared plana theme and locked Executor MCP", () => {
  const overlaid = applyPlanaReadOverlay(STARTING_ORG_POLICY, {
    executor: { url: "https://executor.example/mcp?connection=acme" },
  });
  assert.isTrue((overlaid.themes ?? []).some((theme) => theme.id === "plana"));
  assert.deepEqual(overlaid.settings?.mcpGatewayEnabled, { value: true, locked: true });
  assert.deepEqual(overlaid.settings?.["mcpAppPages.server"], {
    value: "executor",
    locked: true,
  });
  assert.deepEqual(overlaid.settings?.["mcpServers.executor"], {
    value: {
      enabled: true,
      transport: {
        type: "http",
        url: "https://executor.example/mcp?connection=acme",
        headers: [],
        alwaysLoad: true,
      },
    },
    locked: true,
  });
});

it("locks Executor without overriding the organization’s app visibility policy", () => {
  for (const locked of [true, false]) {
    const policy = applyPlanaReadOverlay(
      {
        ...STARTING_ORG_POLICY,
        settings: {
          mcpServers: { value: {}, locked },
          mcpAppPages: { value: { server: "", hidden: ["notes"] }, locked },
        },
      },
      { executor: { url: "https://executor.example/mcp" } },
    );
    assert.isUndefined(orgPolicyProblem(policy));
    const settings = policy.settings!;
    if (locked) {
      assert.deepEqual(settings.mcpAppPages?.value, { server: "executor", hidden: ["notes"] });
      assert.property(settings.mcpServers?.value, "executor");
    } else {
      assert.deepEqual(settings["mcpAppPages.hidden"], { value: ["notes"], locked: false });
      assert.isTrue(settings["mcpServers.executor"]?.locked);
    }
  }
});

it.effect("CPAMP routing preserves each sandbox's organization-scoped Executor connection", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const policySigningKey = Redacted.make("policy-hmac-signing-key");
    const members = new Set(["user_acme", "user_beta", "user_gamma"]);
    const connections = {
      acme: "acme-id",
      beta: "beta-id",
    };
    const auth: PolicyHttp.PolicyHttpAuthConfig = {
      verifyPlanaToken: makePlanaVerifier({}),
      policySigningKey,
      readToken: Redacted.make("read-secret"),
      resolveUserOrgRole: ({ userId }) => Effect.succeed(members.has(userId) ? "member" : null),
      overlayReadPolicy: ({ orgId, document, orgScoped }) =>
        Effect.sync(() => {
          const executor = executorOverlayForOrg({
            orgId,
            orgScoped,
            url: "https://executor.example/mcp",
            connections,
          });
          return {
            document: applyAiGatewayPolicy(
              applyPlanaReadOverlay(document, executor === undefined ? {} : { executor }),
              {
                orgId,
                accountId: "account",
                gatewayId: "gateway",
                gatewayToken: "unused",
                profile: gatewayProfile("dev"),
                supportsLockedModel: true,
                claudeRoute: {
                  kind: "proxy",
                  baseUrl: "https://cpa-public.planasolutions.ai",
                  key: Redacted.make("test-key"),
                  headers: Redacted.make("Access: test"),
                },
              },
            ),
          };
        }),
    };
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const read = (orgId: string, token: string) =>
      Effect.promise(() =>
        handler(
          new Request(`https://policy.plana.local/v1/orgs/${orgId}/policy`, {
            headers: { authorization: `Bearer ${token}` },
          }),
        ),
      );
    const connectionUrl = (raw: unknown) =>
      (raw as { settings?: Record<string, { value?: { transport?: { url: string } } }> })
        .settings?.["mcpServers.executor"]?.value?.transport?.url;
    const sandboxToken = (orgId: string) =>
      signPolicyReadToken(policySigningKey, { orgId, userId: `user_${orgId}` });

    const acmeToken = yield* sandboxToken("acme");
    const acme = yield* read("acme", acmeToken);
    assert.equal(acme.status, 200);
    const body = yield* Effect.promise(() => acme.json());
    assert.include(JSON.stringify(body), "https://cpa-public.planasolutions.ai");
    assert.equal(connectionUrl(body), "https://executor.example/mcp?connection=acme-id");

    const beta = yield* read("beta", yield* sandboxToken("beta"));
    assert.equal(
      connectionUrl(yield* Effect.promise(() => beta.json())),
      "https://executor.example/mcp?connection=beta-id",
    );

    members.delete("user_acme");
    assert.equal((yield* read("acme", acmeToken)).status, 403);

    const gamma = yield* read("gamma", yield* sandboxToken("gamma"));
    assert.equal(gamma.status, 200);
    const gammaBody = yield* Effect.promise(() => gamma.text());
    assert.notInclude(gammaBody, "mcpServers.executor");

    assert.equal((yield* read("acme", yield* sandboxToken("beta"))).status, 403);

    // The legacy static read token reads every organization, so it gets no organization's credentials.
    const legacy = yield* read("acme", "read-secret");
    assert.equal(legacy.status, 200);
    assert.notInclude(yield* Effect.promise(() => legacy.text()), "mcpServers.executor");
  }),
);

it("executorOverlayForOrg never answers from another key or without a bot", () => {
  const connections = { acme: "acme-id" };
  const base = { url: "https://executor.example/mcp", orgScoped: true, connections } as const;
  assert.deepEqual(executorOverlayForOrg({ ...base, orgId: "acme" }), {
    url: "https://executor.example/mcp?connection=acme-id",
  });
  assert.isUndefined(executorOverlayForOrg({ ...base, orgId: "beta" }));
  assert.isUndefined(executorOverlayForOrg({ ...base, orgId: "constructor" }));
  assert.isUndefined(executorOverlayForOrg({ ...base, orgId: "acme", orgScoped: false }));
  assert.isUndefined(executorOverlayForOrg({ ...base, orgId: "acme", connections: undefined }));
});

it.effect("only scoped readers fetch runtime alongside the policy in one object call", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    let policy: StoredOrgPolicy | null = null;
    const runtime = { connection: "acme-id", hasWorkspaceGrant: true, reportingId: "a".repeat(64) };
    const object = {
      getPolicy: () => {
        calls.push("plain");
        return Effect.succeed(policy);
      },
      getScopedPolicy: (orgId: string, stage: string) => {
        calls.push(`${orgId}:${stage}`);
        return Effect.succeed({ policy, runtime });
      },
    };
    const objects = {
      jurisdiction: () => ({ getByName: () => object }),
    } as unknown as Effect.Success<typeof OrgPolicyObject.OrgPolicyObject>;
    const layer = policyLayer.pipe(
      Layer.provide(OrgPolicyObject.layerPolicyStorage(objects, {} as never, () => "dev")),
    );
    const auth: PolicyHttp.PolicyHttpAuthConfig = {
      verifyPlanaToken: makePlanaVerifier({}),
      readToken: Redacted.make("global"),
      orgTokens: { acme: { read: Redacted.make("scoped"), admin: Redacted.make("admin") } },
      overlayReadPolicy: ({ document, runtime }) =>
        Effect.succeed(
          runtime
            ? {
                document: applyPlanaReadOverlay(document, {
                  executor: {
                    url: `https://executor.example/mcp?connection=${runtime.connection}`,
                  },
                }),
                ...(runtime.reportingId && { reportingId: runtime.reportingId }),
              }
            : { document },
        ),
    };
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const read = (token: "scoped" | "global" | "admin", etag?: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request("https://policy.plana.local/v1/orgs/acme/policy", {
            headers: { authorization: `Bearer ${token}`, ...(etag && { "if-none-match": etag }) },
          }),
        );
        assert.deepEqual(calls.splice(0), [token === "scoped" ? "acme:dev" : "plain"]);
        return response;
      });

    const initial = yield* read("scoped");
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("x-plana-reporting-id"), runtime.reportingId);
    const overlay = { executor: { url: "https://executor.example/mcp?connection=acme-id" } };
    assert.deepEqual(
      yield* Effect.promise(() => initial.json()),
      applyPlanaReadOverlay(STARTING_ORG_POLICY, overlay),
    );
    const document = { ...STARTING_ORG_POLICY, organization: "Saved" };
    policy = {
      orgId: "acme",
      document,
      version: 1,
      etag: yield* computePolicyEtag(document),
      updatedBy: "admin",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const saved = yield* read("scoped", initial.headers.get("etag")!);
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.get("x-plana-reporting-id"), runtime.reportingId);
    assert.deepEqual(
      yield* Effect.promise(() => saved.json()),
      applyPlanaReadOverlay(document, overlay),
    );
    const cached = yield* read("scoped", saved.headers.get("etag")!);
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get("x-plana-reporting-id"), runtime.reportingId);
    for (const token of ["admin", "global"] as const) {
      const plain = yield* read(token);
      assert.equal(plain.status, 200);
      assert.equal(plain.headers.get("x-plana-reporting-id"), null);
      assert.deepEqual(yield* Effect.promise(() => plain.json()), document);
    }
  }),
);

it.effect("static read token reads any org; org tokens are scoped to their org", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const auth: PolicyHttp.PolicyHttpAuthConfig = {
      verifyPlanaToken: makePlanaVerifier({}),
      readToken: Redacted.make("read-secret"),
      orgTokens: {
        acme: {
          read: Redacted.make("acme-read-secret"),
          admin: Redacted.make("acme-admin-secret"),
        },
      },
    };
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const request = (method: string, orgId: string, token: string, body?: unknown) =>
      Effect.promise(() =>
        handler(
          new Request(`https://policy.plana.local/v1/orgs/${orgId}/policy`, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        ),
      );

    assert.equal((yield* request("GET", "acme", "read-secret")).status, 200);
    assert.equal((yield* request("GET", "other", "read-secret")).status, 200);
    assert.equal((yield* request("GET", "acme", "acme-read-secret")).status, 200);
    assert.equal((yield* request("GET", "other", "acme-read-secret")).status, 403);
    assert.equal((yield* request("GET", "other", "acme-admin-secret")).status, 403);
    assert.equal((yield* request("PUT", "acme", "read-secret", { schemaVersion: 1 })).status, 403);
    assert.equal(
      (yield* request("PUT", "acme", "acme-read-secret", { schemaVersion: 1 })).status,
      403,
    );
  }),
);

it.effect("lists a user's organizations only for the relay's internal token", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer({
            verifyPlanaToken: makePlanaVerifier({
              "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "admin" },
            }),
            policySigningKey: Redacted.make("internal-relay-secret"),
            listUserOrganizations: (userId) =>
              Effect.succeed(
                userId === "user_acme" ? [{ id: "m1", organizationId: "acme", joinedAt: 123 }] : [],
              ),
          }).pipe(Layer.provide([layer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const get = (userId: string, token?: string) =>
      Effect.promise(() =>
        handler(
          new Request(`https://policy.plana.local/v1/internal/users/${userId}/organizations`, {
            headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
          }),
        ),
      );

    const listed = yield* get("user_acme", "internal-relay-secret");
    assert.equal(listed.status, 200);
    assert.deepEqual(yield* Effect.promise(() => listed.json()), {
      organizationIds: ["acme"],
      membership: { id: "m1", organizationId: "acme", joinedAt: 123 },
    });
    const none = yield* get("user_other", "internal-relay-secret");
    assert.deepEqual(yield* Effect.promise(() => none.json()), { organizationIds: [] });
    assert.equal((yield* get("user_acme")).status, 401);
    assert.equal((yield* get("user_acme", "acme-admin-jwt")).status, 401);
  }),
);

it.effect("only resolves a private file parent after verifying current membership", () =>
  Effect.gen(function* () {
    const token = yield* signProjectFilesToken(projectFilesTokenKey, {
      environmentId: EnvironmentId.make("env-0123456789abcdef01234567"),
      orgId: "new-org",
      userId: "user_new",
    });
    const requests: string[] = [];
    const resolve = (orgId: string) =>
      Effect.sync(() => {
        requests.push(orgId);
        return {
          bucketName: "single-company",
          endpoint: "https://acct.eu.r2.cloudflarestorage.com",
          region: "auto" as const,
          accessKeyId: "restricted",
          secretAccessKey: "private-parent",
        };
      });
    const path = "/v1/project-files/outputs/r2-credentials";
    const missing = yield* makeProjectFilesClient(undefined, { resolve });
    assert.equal((yield* missing(path, token)).status, 403);
    let member = false;
    const get = yield* makeProjectFilesClient(
      ({ orgId, userId }) =>
        Effect.succeed(member && orgId === "new-org" && userId === "user_new" ? "member" : null),
      { resolve },
    );
    assert.equal((yield* get(path, token)).status, 403);
    assert.deepEqual(requests, []);
    member = true;
    const outage = yield* makeProjectFilesClient(() => Effect.succeed("member"), {
      resolve: () => Effect.fail("unavailable" as const),
    });
    assert.equal((yield* outage(path, token)).status, 503);
    const grant = yield* get(path, token);
    assert.equal(grant.status, 200);
    const data = yield* Effect.promise(() => grant.text());
    assert.include(data, "orgs/new-org/outputs/");
    assert.notInclude(data, "private-parent");
    member = false;
    assert.equal((yield* get(path, token)).status, 403);
    assert.deepEqual(requests, ["new-org"]);
  }),
);

it.effect(
  "shares one stage project while keeping signed organizations and conversations distinct",
  () =>
    Effect.gen(function* () {
      const project: Project = {
        stage: "dev",
        projectId: "3e7dc540-4149-4dbb-8c2c-b0e42d75f563",
        token: Redacted.make("test-writer"),
        prompts: { claudeAgent: [], codex: [] },
      };
      const first = applyBraintrustPolicy(STARTING_ORG_POLICY, project, "first-private-org");
      const second = applyBraintrustPolicy(STARTING_ORG_POLICY, project, "second-private-org");
      assert.notEqual(first.organizationId, second.organizationId);
      assert.notEqual(first.document.agentTraceRevision, second.document.agentTraceRevision);
      assert.notInclude(JSON.stringify(first.document), "test-writer");
      assert.notInclude(JSON.stringify(first.document), "launchArgs");
      assert.deepEqual(first.document.limits, STARTING_ORG_POLICY.limits);
      const off = applyBraintrustPolicy(
        { ...STARTING_ORG_POLICY, limits: { telemetry: false } },
        project,
        "first-private-org",
      );
      assert.isUndefined(off.document.agentTraceRevision);
      const all = applyBraintrustPolicy(
        { schemaVersion: 1, organization: "test" },
        project,
        "first-private-org",
      );
      for (const driver of TraceDriver.literals)
        assert.isString(agentTraceRevisionFor(all.document, driver));
      assert.isUndefined(all.document.limits);
      const key = Redacted.make("test-key");
      const sign = (orgId: string) =>
        signProjectFilesToken(key, {
          orgId,
          userId: "user",
          environmentId: EnvironmentId.make("env-0123456789abcdef01234567"),
        });
      const token = yield* sign("first-private-org");
      const other = yield* sign("second-private-org");
      const span = {
        driver: "claudeAgent",
        revision: first.document.agentTraceRevision,
        conversationId: "a".repeat(64),
        name: "t3.run",
        runHash: "b".repeat(64),
        spanId: "c".repeat(16),
        start: 100,
        end: 200,
        status: "completed",
      };
      const { layer } = makeTestLayer();
      let partial = false;
      const native: Request[] = [];
      const sent: Request[] = [];
      const live = { ...project, reader: Redacted.make("reader") };
      const legacy = applyBraintrustPolicy(STARTING_ORG_POLICY, live, "first-private-org", false);
      assert.equal(legacy.document.agentTraceRevision, first.document.agentTraceRevision);
      const prior = applyBraintrustPolicy(
        STARTING_ORG_POLICY,
        {
          ...live,
          prompts: {
            claudeAgent: [
              { id: project.projectId, version: "42", text: "private instructions", latest: true },
            ],
            codex: [],
          },
        },
        "first-private-org",
      );
      const revision = prior.document.agentTraceRevision!;
      const current = applyBraintrustPolicy(STARTING_ORG_POLICY, live, "first-private-org").document
        .agentTraceRevision;
      assert.isTrue(allowsTraceRevision(current, revision));
      assert.isFalse(allowsTraceRevision(undefined, revision));
      assert.isFalse(allowsTraceRevision(second.document.agentTraceRevision, revision));
      const send = (bearer: string, body: object, member = true) =>
        AgentTraces.ingest(
          HttpServerRequest.fromWeb(
            new Request("https://policy.example/v1/internal/agent-traces", {
              method: "POST",
              headers: { authorization: "Bearer " + bearer },
              body: JSON.stringify(Array.isArray(body) || "comment" in body ? body : [body]),
            }),
          ),
          key,
          live,
          () => Effect.succeed(member ? "member" : null),
          (orgId, revisions) =>
            Effect.succeed(
              orgId === "first-private-org" && revisions.includes(revision)
                ? [{ revision, ...prior.versions }]
                : [],
            ),
        ).pipe(
          Effect.provide(layer),
          Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
            const outbound = new Request(input, init);
            (outbound.url.includes("/project_logs/") ? native : sent).push(outbound);
            if (partial) return new Response(new Uint8Array([10, 2, 8, 1]));
            return new Response(null, { status: 204 });
          }),
          Effect.map((response) => response.status),
        );
      assert.equal(yield* send(other, span), 403);
      assert.equal(yield* send(token, span, false), 403);
      assert.equal(yield* send(token, { ...span, revision: "d".repeat(64) }), 403);
      assert.equal(yield* send(token, { ...span, input: "private" }), 400);
      assert.equal(yield* send(token, { ...span, name: "chat", userText: "private" }), 403);
      assert.equal(yield* send(token, { ...span, name: "tool.executor", tool: "private" }), 400);
      assert.equal(yield* send(token, { ...span, model: "/private/path" }), 400);
      assert.equal(yield* send(token, { ...span, driver: "pi" }), 403);
      assert.equal(yield* send(token, span), 204);
      assert.equal(
        yield* send(other, { ...span, revision: second.document.agentTraceRevision }),
        204,
      );
      assert.lengthOf(sent, 2);
      for (const [index, view] of [first, second].entries()) {
        const request = sent[index]!;
        assert.equal(request.url, "https://api-eu.braintrust.dev/otel/v1/traces");
        assert.equal(request.headers.get("x-bt-parent"), "project_id:" + project.projectId);
        assert.equal(request.headers.get("authorization"), "Bearer test-writer");
        assert.equal(request.headers.get("content-type"), "application/x-protobuf");
        const body = yield* Effect.promise(() => request.text());
        assert.include(body, "braintrust.metadata.organization_id");
        assert.include(body, view.organizationId);
        assert.include(body, hashTelemetryId(view.organizationId + ":" + span.conversationId));
        assert.notInclude(body, "private-org");
      }
      const previous = { ...span, revision };
      assert.equal(yield* send(other, previous), 403);
      assert.equal(yield* send(token, previous, false), 403);
      assert.equal(yield* send(token, { ...previous, driver: "pi" }), 403);
      assert.equal(
        yield* send(token, { ...span, revision: revision.slice(0, 32) + "0".repeat(32) }),
        403,
      );
      assert.equal(yield* send(token, [previous, { ...span, revision: current }]), 204);
      const encoded = yield* Effect.promise(() => sent[2]!.text());
      assert.include(encoded, project.projectId + "@42");
      assert.deepEqual(yield* Effect.promise(() => native[0]!.json()), {
        events: [
          {
            id: span.spanId,
            _is_merge: true,
            origin: {
              object_type: "prompt",
              object_id: project.projectId,
              id: project.projectId,
              _xact_id: "42",
            },
          },
        ],
      });
      assert.notInclude(encoded, "private instructions");
      const feedback = {
        revision,
        driver: span.driver,
        runId: "local-run",
        comment: "Please add sources",
      };
      assert.equal(yield* send(other, feedback), 403);
      assert.equal(yield* send(token, feedback, false), 403);
      assert.equal(yield* send(token, feedback), 204);
      assert.isTrue(native[1]!.url.endsWith("/feedback"));
      const traceId = agentTraceId(revision, hashTelemetryId(feedback.runId));
      assert.deepEqual(yield* Effect.promise(() => native[1]!.json()), {
        feedback: [
          {
            id: hashTelemetryId(traceId + ":t3.run:local-run").slice(0, 16),
            comment: feedback.comment,
            source: "external",
          },
        ],
      });
      assert.equal(
        yield* send(token, [
          {
            ...span,
            name: "chat",
            model: "claude-opus-5-5",
            usageStatus: "complete",
            inputTokens: 10,
            outputTokens: 4,
            cachedTokens: 3,
            cost: { source: "provider", usd: 0.01433416 },
          },
          { ...span, spanId: "b".repeat(16), name: "workspace.prepare" },
          { ...span, spanId: "d".repeat(16), name: "tool.executor", tool: "executor.search" },
          { ...span, spanId: "e".repeat(16), name: "tool.command", status: "failed", exitCode: 1 },
        ]),
        204,
      );
      const detail = yield* Effect.promise(() => sent[3]!.text());
      assert.include(detail, "chat claude-opus-5-5");
      assert.include(detail, "workspace.prepare");
      assert.include(detail, "braintrust.metrics.estimated_cost");
      assert.include(detail, "plana.cost_source");
      assert.include(detail, "gen_ai.usage.cache_read.input_tokens");
      assert.include(detail, "executor.search");
      assert.include(detail, "exit 1");
      assert.notInclude(detail, "braintrust.input_json");
      yield* Effect.gen(function* () {
        const plane = yield* PolicyControlPlane;
        yield* plane.putOrgPolicy({
          orgId: "first-private-org",
          actor: "admin",
          document: { ...STARTING_ORG_POLICY, agentTraceMessages: "redacted" },
        });
      }).pipe(Effect.provide(layer));
      assert.equal(
        yield* send(token, {
          ...span,
          name: "chat",
          userText: "[redacted]",
          assistantText: "[redacted]",
        }),
        204,
      );
      const messages = yield* Effect.promise(() => sent[4]!.text());
      assert.include(messages, "braintrust.input_json");
      assert.include(messages, "braintrust.output_json");
      assert.equal(
        yield* send(other, {
          ...span,
          revision: second.document.agentTraceRevision,
          name: "chat",
          userText: "private",
        }),
        403,
      );
      partial = true;
      assert.equal(yield* send(token, previous), 202);
    }),
);

it.effect("refreshes saved instructions and retains the last valid project-local version", () =>
  Effect.gen(function* () {
    const id = "3e7dc540-4149-4dbb-8c2c-b0e42d75f563";
    const project: Project = {
      stage: "dev",
      projectId: "e35b8363-e865-4c94-b9e3-e448aee07e83",
      token: Redacted.make("writer"),
      reader: Redacted.make("reader"),
      prompts: { claudeAgent: [{ id, version: "1", text: "snapshot", latest: true }], codex: [] },
    };
    const read = (
      version: string,
      content: string,
      projectId = project.projectId,
      source = project,
    ) =>
      refreshProject(source, "org").pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () =>
          Response.json({
            id,
            _xact_id: version,
            project_id: projectId,
            org_id: id,
            log_id: "p",
            slug: "default",
            name: "Default",
            prompt_data: { prompt: { type: "chat", messages: [{ role: "system", content }] } },
          }),
        ),
      );
    const text = "Plana's rules\nUse Executor.";
    const first = yield* read("2", text);
    const policy = applyBraintrustPolicy(STARTING_ORG_POLICY, first, "org");
    assert.deepEqual(
      tokenizeCliArgs(
        policy.document.limits?.providers?.instances?.[ProviderDriverKind.make("claudeAgent")]
          ?.launchArgs,
      ),
      ["--append-system-prompt", text],
    );
    assert.deepEqual(yield* read("3", "next"), first);
    yield* TestClock.adjust("16 seconds");
    const next = yield* read("3", "next");
    assert.notEqual(
      applyBraintrustPolicy(STARTING_ORG_POLICY, next, "org").document.agentTraceRevision,
      policy.document.agentTraceRevision,
    );
    yield* TestClock.adjust("16 seconds");
    assert.deepEqual(yield* read("4", "wrong", id), next);
    yield* TestClock.adjust("16 seconds");
    assert.deepEqual(yield* read("5", "{{input}}"), next);
    const promoted = {
      ...project,
      prompts: {
        claudeAgent: [{ id, version: "2", text: "snapshot", environment: "production" }],
        codex: [],
      },
    };
    assert.equal(
      (yield* read("7", "promoted", project.projectId, promoted)).prompts.claudeAgent[0]?.version,
      "7",
    );
    yield* TestClock.adjust("16 seconds");
    assert.equal(
      (yield* read("2", "rollback", project.projectId, promoted)).prompts.claudeAgent[0]?.version,
      "2",
    );
  }),
);

it.effect(
  "uses only the signed organization's Braintrust parameters and tracks their version",
  () =>
    Effect.gen(function* () {
      const id = "a517a57c-d473-413d-99ef-a2fa4cec4335";
      const project: Project = {
        stage: "dev",
        projectId: "6e28ceb3-95fc-4f3c-889d-5637799104aa",
        reader: Redacted.make("reader"),
        token: Redacted.make("writer"),
        prompts: {
          claudeAgent: [{ id, version: "8", text: "Shared\n{{organization_instructions}}" }],
          codex: [],
        },
      };
      const read = (org: string, text: string | null, version = "1", owner = org) =>
        refreshProject(project, org).pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (input) => {
            const slug = new URL(new Request(input).url).searchParams.get("slug");
            if (slug !== "org-" + planaOrganizationId(org).slice(0, 32))
              return Response.json({ objects: [] });
            return Response.json({
              objects: [
                {
                  id,
                  _xact_id: version,
                  project_id: project.projectId,
                  org_id: id,
                  log_id: "p",
                  slug: "org-" + planaOrganizationId(owner).slice(0, 32),
                  name: "Instructions",
                  function_type: "parameters",
                  function_data: {
                    type: "parameters",
                    data: { organization_instructions: text },
                    __schema: {
                      type: "object",
                      properties: { organization_instructions: { type: "string" } },
                    },
                  },
                },
              ],
            });
          }),
        );
      const first = yield* read("A", "A's rules $&");
      assert.equal(first.prompts.claudeAgent[0]?.text, "Shared\nA's rules $&");
      assert.equal(
        (yield* read("B", "A's rules", "1", "A")).prompts.claudeAgent[0]?.text,
        "Shared",
      );
      yield* TestClock.adjust("16 seconds");
      assert.equal((yield* read("B", "B only")).prompts.claudeAgent[0]?.text, "Shared\nB only");
      const next = yield* read("A", "next", "2");
      assert.equal(next.prompts.claudeAgent[0]?.text, "Shared\nnext");
      const view = (source: Project) => applyBraintrustPolicy(STARTING_ORG_POLICY, source, "A");
      assert.notEqual(view(first).digest, view(next).digest);
      assert.include(view(next).versions.claudeAgent, id + "@2");
      yield* TestClock.adjust("16 seconds");
      assert.deepEqual(yield* read("A", "B only", "3", "B"), next);
      yield* TestClock.adjust("16 seconds");
      assert.equal((yield* read("A", null, "4")).prompts.claudeAgent[0]?.text, "Shared");
    }),
);
