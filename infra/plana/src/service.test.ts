import { orgPolicyProblem } from "@t3tools/client-runtime/org-policy";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as TestClock from "effect/testing/TestClock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { applyAiGatewayPolicy, gatewayProfile } from "./aiGateway.ts";
import { checkPolicy } from "./policyRollout.ts";
import { PlanaTokenRejected } from "./auth/planaToken.ts";
import type { OrgRole } from "@t3tools/shared/planaRoles";
import * as PolicyHttp from "./http.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { signProjectFilesToken } from "./projectFiles.ts";
import { loadExecutorConnections } from "./provisioning/workflow.ts";
import { signSandboxBackupToken } from "./sandboxBackup.ts";
import { PolicyControlPlane, PolicyStorage, computePolicyEtag } from "./service.ts";
import { applyPlanaReadOverlay, executorOverlayForOrg } from "./worker.ts";
import { policyTestLayer } from "./policyTestLayer.ts";

const servePolicy = Effect.fn(function* (auth: Partial<PolicyHttp.PolicyHttpAuthConfig> = {}) {
  const services = yield* Layer.build(policyTestLayer);
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        PolicyHttp.layer({
          verifyPlanaToken: makePlanaVerifier({}),
          resolveUserOrgRole: () => Effect.succeed(null),
          listUserOrganizations: () => Effect.succeed([]),
          canInspect: () => Effect.succeed(false),
          ...auth,
        }).pipe(Layer.provide([Layer.succeedContext(services), HttpServer.layerServices])),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  const context = yield* Effect.context<never>();
  const request = (input: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  }) =>
    Effect.promise(() =>
      handler(
        new Request(`https://policy.plana.local${input.url}`, {
          method: input.method ?? "GET",
          headers: {
            ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
            ...input.headers,
          },
          ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
        }),
        context,
      ),
    );
  const read = (org: string, token?: string, headers?: Record<string, string>) =>
    request({
      url: `/v1/orgs/${org}/policy`,
      headers: { ...(token && { authorization: "Bearer " + token }), ...headers },
    });
  const write = (org: string, token: string, body: unknown, etag?: string) =>
    request({
      method: "PUT",
      url: `/v1/orgs/${org}/policy`,
      body,
      headers: {
        authorization: "Bearer " + token,
        ...(etag !== undefined && { "if-match": etag }),
      },
    });
  return {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      handler(new Request(input, init), context),
    request,
    read,
    write,
    storage: Context.get(services, PolicyStorage),
  };
});

const makePlanaVerifier =
  (
    tokens: Record<
      string,
      { userId: string; orgId: string | null; orgRole: OrgRole | null; operatorId?: string }
    >,
  ) =>
  (token: string) => {
    const claims = tokens[token];
    return claims !== undefined
      ? Effect.succeed(claims)
      : Effect.fail(new PlanaTokenRejected({ cause: "test" }));
  };

it.effect("validates org policies", () =>
  Effect.gen(function* () {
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

    const invalid = [
      {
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
      { clientSettings: { unknownClientKey: { value: true, locked: false } } },
      { clientSettings: { "speechPostProcessingPrompt.typoKey": { value: "x", locked: true } } },
      { settings: { "storageCleanup.typo": { value: 7, locked: true } } },
      { settings: { projectSettingsOverrides: { value: {}, locked: true } } },
      {
        limits: {
          providers: {
            instances: { claudeAgent: { locked: true, authMethod: "agent-platform" } },
          },
        },
      },
      // Sandboxes reject a policy holding a credential, so the service must too.
      {
        settings: {
          providerInstances: {
            value: { gemini: { driver: "antigravity", config: { apiKey: "corp-key" } } },
            locked: true,
          },
        },
      },
      { settings: { "storageCleanup.worktree": { value: { maxAgeDays: 7 }, locked: true } } },
      {
        settings: {
          "sourceControlHosts.github": {
            value: { tokens: { "github.com": "ghp_plaintext" } },
            locked: true,
          },
        },
      },
    ];
    for (const extra of invalid) {
      const error = yield* plane
        .putOrgPolicy({
          orgId: "acme",
          actor: "minoo@plana.se",
          document: { schemaVersion: 1, organization: "Acme", ...extra },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "PolicyValidationError");
    }
  }).pipe(Effect.provide(policyTestLayer)),
);

it.effect(
  "GET is read-only (version 0 without storage writes), enforces auth, and returns 304 on matching ETag",
  () =>
    Effect.gen(function* () {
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
      const auth: Partial<PolicyHttp.PolicyHttpAuthConfig> = {
        verifyPlanaToken: makePlanaVerifier({
          "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "admin" },
          "acting-admin": {
            userId: "user_acme",
            orgId: "acme",
            orgRole: "admin",
            operatorId: "staff",
          },
          "missing-admin-jwt": {
            userId: "user_missing",
            orgId: "missing-org",
            orgRole: "admin",
          },
        }),
        policySigningKey,
        resolveUserOrgRole: () => Effect.succeed("admin"),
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
      const { request, read, write, storage, fetch } = yield* servePolicy(auth);
      yield* checkPolicy("https://policy.plana.local").pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      const admin = "acme-admin-jwt";
      assert.equal((yield* read("acme")).status, 401);
      assert.equal((yield* read("new-org", "policy-hmac-signing-key")).status, 401);
      assert.equal((yield* read("acme", newOrgReadToken)).status, 403);
      const started = yield* read("new-org", newOrgReadToken);
      assert.equal(started.status, 200);
      assert.equal(started.headers.get("x-policy-version"), "0");
      assert.deepEqual(yield* Effect.promise(() => started.json()), STARTING_ORG_POLICY);
      assert.isNull((yield* storage.getPolicy("new-org", false)).policy);
      assert.deepEqual(yield* storage.listAuditLog("new-org", 10), []);

      const acmeRead0 = yield* read("acme", admin);
      assert.equal(acmeRead0.status, 200);
      assert.equal(acmeRead0.headers.get("x-policy-version"), "0");
      const startingEtag = acmeRead0.headers.get("etag")!;
      assert.equal(startingEtag, started.headers.get("etag"));
      assert.equal(startingEtag, yield* computePolicyEtag(STARTING_ORG_POLICY));

      const document = {
        schemaVersion: 1,
        organization: "Acme Fastigheter",
        ui: { shell: "plana", hidden: ["git", "dev"] },
      };
      const put = yield* request({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: {
          authorization: "Bearer acting-admin",
          "if-match": startingEtag,
          "x-actor": "minoo@plana.se",
        },
        body: document,
      });
      assert.equal(put.status, 200);
      assert.equal(
        (yield* storage.listAuditLog("acme", 1))[0]?.actor,
        "user:staff as user:user_acme",
      );
      const etag = put.headers.get("etag");
      assert.isString(etag);
      assert.equal(put.headers.get("x-policy-version"), "1");

      const preflight = yield* request({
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

      const getFresh = yield* read("acme", acmeReadToken, { origin: "https://app.plana.se" });
      assert.equal(getFresh.status, 200);
      assert.equal(getFresh.headers.get("etag"), etag);
      assert.equal(getFresh.headers.get("x-policy-version"), "1");
      assert.equal(getFresh.headers.get("cache-control"), "private, no-store");
      assert.equal(getFresh.headers.get("access-control-allow-origin"), "*");
      assert.include(getFresh.headers.get("access-control-expose-headers") ?? "", "etag");
      assert.deepEqual(yield* Effect.promise(() => getFresh.json()), document);

      assert.equal((yield* read("other-org", admin)).status, 403);
      assert.equal((yield* read("%20", admin)).status, 400);
      const getCached = yield* read("acme", acmeReadToken, { "if-none-match": etag! });
      assert.equal(getCached.status, 304);
      assert.equal(getCached.headers.get("etag"), etag);
      assert.equal((yield* write("acme", acmeReadToken, document)).status, 403);
      const audit = yield* request({
        url: "/v1/orgs/acme/audit",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      assert.equal(audit.status, 403);
      const invalid = yield* write("acme", admin, {
        ...document,
        settings: {
          "sourceControlHosts.github": {
            value: { tokens: { "github.com": "ghp_plaintext" } },
            locked: true,
          },
        },
      });
      assert.equal(invalid.status, 400);
      const update = { schemaVersion: 1, organization: "Acme Updated" };
      for (const tag of ['"stale-etag"', "", "W/", "W/*"]) {
        assert.equal((yield* write("acme", admin, update, tag)).status, 412);
      }
      assert.equal((yield* write("missing-org", "missing-admin-jwt", update, "*")).status, 412);
      const updated = yield* write("acme", admin, update, "*");
      assert.equal(updated.status, 200);
      // Cloudflare can weaken an ETag when compressing a response.
      assert.equal(
        (yield* write("acme", admin, document, `W/${updated.headers.get("etag")}`)).status,
        200,
      );

      const backupUnauth = yield* request({
        method: "GET",
        url: "/v1/sandbox-backup-credentials",
      });
      assert.equal(backupUnauth.status, 403);

      const envId = EnvironmentId.make("env-0123456789abcdef01234567");
      const backupToken = yield* signSandboxBackupToken(backupKey, envId);
      const backupOk = yield* request({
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
    const { request } = yield* servePolicy();
    const res = yield* request({ url: "/v1/sandbox-backup-credentials" });
    assert.equal(res.status, 503);
  }),
);

const projectFilesTokenKey = Redacted.make("backup-hmac-secret");
const projectFilesToken = signProjectFilesToken(projectFilesTokenKey, {
  environmentId: EnvironmentId.make("env-0123456789abcdef01234567"),
  orgId: "acme",
  userId: "user_acme",
});

const makeProjectFilesClient = Effect.fn(function* (
  resolveUserOrgRole: PolicyHttp.PolicyHttpAuthConfig["resolveUserOrgRole"],
  {
    uploaded,
    executorFor = () => Effect.undefined,
    resolve,
  }: {
    uploaded?: string[];
    executorFor?: NonNullable<PolicyHttp.PolicyHttpAuthConfig["projectFiles"]>["executorFor"];
    resolve?: NonNullable<PolicyHttp.PolicyHttpAuthConfig["projectFiles"]>["resolve"];
  } = {},
) {
  const { request } = yield* servePolicy({
    verifyPlanaToken: makePlanaVerifier({
      admin: { userId: "user_acme", orgId: "acme", orgRole: "admin" },
      member: { userId: "user_acme", orgId: "acme", orgRole: "member" },
    }),
    resolveUserOrgRole,
    projectFiles: {
      tokenKey: projectFilesTokenKey,
      executorFor,
      upload: (_orgId, key) =>
        Effect.sync(() => {
          uploaded?.push(key);
          return 201;
        }),
      resolve:
        resolve ??
        ((orgId) =>
          Effect.succeed(
            orgId === "acme"
              ? {
                  endpoint: "https://acct.eu.r2.cloudflarestorage.com",
                  bucketName: "plana-project-files",
                  region: "auto" as const,
                  accessKeyId: "r2-key-id",
                  secretAccessKey: "r2-secret",
                }
              : undefined,
          )),
    },
  });
  return (path: string, authorization?: string, uploadBytes?: number, body?: string) =>
    request({
      method: uploadBytes === undefined && !body ? "GET" : "PUT",
      ...(body ? { body: JSON.parse(body) } : {}),
      url: path,
      headers: {
        ...(authorization === undefined ? {} : { authorization }),
        ...(uploadBytes === undefined ? {} : { "content-length": String(uploadBytes) }),
      },
    });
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

it.effect("binds an app upload to a signed file, current membership and a short expiry", () =>
  Effect.gen(function* () {
    const keys = yield* Effect.promise(() =>
      crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]),
    );
    const fileKey = Buffer.from(
      yield* Effect.promise(() => crypto.subtle.exportKey("raw", keys.publicKey)),
    ).toString("base64url");
    let role: OrgRole | null = "member";
    let assigned = "app_acme";
    const uploaded: string[] = [];
    const request = yield* makeProjectFilesClient(() => Effect.sync(() => role), {
      uploaded,
      executorFor: () => Effect.succeed({ app: assigned, fileKey }),
    });
    const intent = (name: string, app = "app_acme", size = 4) =>
      Effect.gen(function* () {
        const message = JSON.stringify({
          app,
          operation: "upload",
          folder: "Piloter/Å",
          name,
          size,
          timestamp: yield* Effect.clockWith((c) => c.currentTimeMillis),
        });
        const signature = Buffer.from(
          yield* Effect.promise(() =>
            crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(message)),
          ),
        ).toString("base64url");
        return JSON.stringify({ message, signature });
      });
    const authorize = (body: string, bearer = "member") =>
      request("/v1/app-authorizations", "Bearer " + bearer, undefined, body);
    const proof = yield* intent("plan.pdf");
    assert.equal((yield* authorize(proof, "invalid")).status, 403);
    assert.equal((yield* authorize(proof.replace("plan.pdf", "other.pdf"))).status, 403);
    assert.equal((yield* authorize(yield* intent("plan.pdf", "app_other"))).status, 403);
    assert.equal((yield* authorize(yield* intent("../plan.pdf"))).status, 403);
    assert.equal((yield* authorize(yield* intent("large", "app_acme", 100_000_001))).status, 403);
    assert.equal((yield* authorize(yield* intent(".hidden"))).status, 400);
    assert.equal((yield* authorize(yield* intent("bad.tmp"))).status, 400);
    const response = yield* authorize(proof);
    assert.equal(response.status, 200);
    const { grant } = yield* Effect.promise(() => response.json() as Promise<{ grant: string }>);
    const put = (size = 4, token = grant) => request("/v1/app-uploads", "Bearer " + token, size);
    assert.equal((yield* put(4, grant + "x")).status, 403);
    assert.equal((yield* put(5)).status, 400);
    assigned = "app_other";
    assert.equal((yield* put()).status, 403);
    assigned = "app_acme";
    role = null;
    assert.equal((yield* put()).status, 403);
    role = "member";
    assert.equal((yield* put()).status, 201);
    yield* TestClock.adjust("61 seconds");
    assert.equal((yield* put()).status, 403);
    assert.equal((yield* authorize(proof)).status, 403);
    assert.deepEqual(uploaded, ["orgs/acme/files/Piloter/Å/plan.pdf"]);
  }),
);

it.effect("scopes /v1/project-files credentials to the token's org and project outputs", () =>
  Effect.gen(function* () {
    const get = yield* makeProjectFilesClient(() => Effect.succeed("member"));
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
  "overlays gateway credentials only for the member's managed sandbox and serves base policy to other hosts",
  () =>
    Effect.gen(function* () {
      let gatewayToken = "cf-aig-token-v1";
      const policySigningKey = Redacted.make("policy-hmac-signing-key");
      const member = { orgId: "acme", userId: "user_acme" };
      const acmeSandboxToken = yield* signPolicyReadToken(policySigningKey, {
        ...member,
        environmentId: sandboxEnvironmentIdForUser(member.userId),
      });
      const auth: Partial<PolicyHttp.PolicyHttpAuthConfig> = {
        verifyPlanaToken: makePlanaVerifier({
          "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "admin" },
        }),
        policySigningKey,
        resolveUserOrgRole: () => Effect.succeed("admin"),
        readToken: Redacted.make("global-read"),
        overlayReadPolicy: ({ orgId, document, supportsLockedModel }) =>
          Effect.sync(() => ({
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
      const { read, write } = yield* servePolicy(auth);

      const globalRead = yield* read("acme", "global-read");
      assert.equal(globalRead.status, 200);
      assert.notInclude(yield* Effect.promise(() => globalRead.text()), gatewayToken);

      // Admin reads the clean stored policy (no gateway token) and saves back with If-Match.
      const adminRead = yield* read("acme", "acme-admin-jwt");
      assert.equal(adminRead.status, 200);
      const adminEtag = adminRead.headers.get("etag")!;
      const adminBody = yield* Effect.promise(() => adminRead.text());
      assert.notInclude(adminBody, gatewayToken);
      assert.deepEqual(JSON.parse(adminBody), STARTING_ORG_POLICY);

      // Sandbox read caller receives the overlaid AI Gateway routing and a distinct ETag.
      const sandboxRead = yield* read("acme", acmeSandboxToken);
      assert.equal(sandboxRead.status, 200);
      const sandboxEtagV1 = sandboxRead.headers.get("etag")!;
      assert.notEqual(sandboxEtagV1, adminEtag);
      const sandboxBody = yield* Effect.promise(() => sandboxRead.text());
      assert.include(sandboxBody, `cf-aig-authorization: Bearer ${gatewayToken}`);
      assert.include(
        sandboxBody,
        String.raw`cf-aig-metadata: {\"orgId\":\"acme\",\"environment\":\"prod\",\"app\":\"t3\",\"harness\":\"claude\"}`,
      );

      for (const claims of [member, { ...member, environmentId: "env-laptop" }]) {
        const token = yield* signPolicyReadToken(policySigningKey, claims);
        const base = yield* read("acme", token, { "if-none-match": sandboxEtagV1 });
        assert.equal(base.status, 200);
        assert.equal(base.headers.get("etag"), adminEtag);
        assert.deepEqual(yield* Effect.promise(() => base.json()), STARTING_ORG_POLICY);
      }

      // Matching ETag returns 304 Not Modified.
      const cached = yield* read("acme", acmeSandboxToken, { "if-none-match": sandboxEtagV1 });
      assert.equal(cached.status, 304);

      // Rotating the gateway token busts the sandbox ETag so sandboxes fetch the new token.
      gatewayToken = "cf-aig-token-v2";
      const afterRotation = yield* read("acme", acmeSandboxToken, {
        "if-none-match": sandboxEtagV1,
      });
      assert.equal(afterRotation.status, 200);
      assert.notEqual(afterRotation.headers.get("etag"), sandboxEtagV1);
      assert.include(yield* Effect.promise(() => afterRotation.text()), "cf-aig-token-v2");

      // Admin PUT with the original stored ETag still succeeds cleanly.
      const adminWrite = yield* write(
        "acme",
        "acme-admin-jwt",
        { ...STARTING_ORG_POLICY, organization: "Acme Updated" },
        adminEtag,
      );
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
    const policySigningKey = Redacted.make("policy-hmac-signing-key");
    const members = new Set(["user_acme", "user_beta", "user_gamma"]);
    const connections = new Map([
      ["acme", "acme-id"],
      ["beta", "beta-id"],
    ]);
    const auth: Partial<PolicyHttp.PolicyHttpAuthConfig> = {
      policySigningKey,
      readToken: Redacted.make("read-secret"),
      resolveUserOrgRole: ({ userId }) => Effect.succeed(members.has(userId) ? "member" : null),
      overlayReadPolicy: ({ orgId, document }) =>
        Effect.sync(() => {
          const executor = executorOverlayForOrg({
            orgId,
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
    const { read } = yield* servePolicy(auth);
    const connectionUrl = (raw: unknown) =>
      (raw as { settings?: Record<string, { value?: { transport?: { url: string } } }> })
        .settings?.["mcpServers.executor"]?.value?.transport?.url;
    const sandboxToken = (orgId: string) =>
      signPolicyReadToken(policySigningKey, {
        orgId,
        userId: `user_${orgId}`,
        environmentId: sandboxEnvironmentIdForUser(`user_${orgId}`),
      });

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

it.effect("legacy Executor connections must belong to exactly one organization", () =>
  Effect.gen(function* () {
    const load = (raw?: string) =>
      loadExecutorConnections.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown(raw === undefined ? {} : { PLANA_EXECUTOR_CONNECTIONS: raw }),
        ),
      );
    assert.isTrue(Exit.isFailure(yield* Effect.exit(load('{"acme":"acme-id","beta":"acme-id"}'))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(load('{"acme":" acme-id"}'))));
    const { byOrg: connections } = yield* load('{"acme":"acme-id"}');
    const base = { url: "https://executor.example/mcp", connections };
    assert.deepEqual(executorOverlayForOrg({ ...base, orgId: "acme" }), {
      url: "https://executor.example/mcp?connection=acme-id",
      connection: "acme-id",
    });
    assert.isUndefined(executorOverlayForOrg({ ...base, orgId: "beta" }));
    assert.isUndefined(executorOverlayForOrg({ ...base, orgId: "constructor" }));
    assert.isUndefined(
      executorOverlayForOrg({ ...base, orgId: "acme", connections: (yield* load()).byOrg }),
    );
  }),
);

it.effect("static read token reads any org; org tokens are scoped to their org", () =>
  Effect.gen(function* () {
    const auth: Partial<PolicyHttp.PolicyHttpAuthConfig> = {
      readToken: Redacted.make("read-secret"),
      orgTokens: {
        acme: {
          read: Redacted.make("acme-read-secret"),
          admin: Redacted.make("acme-admin-secret"),
        },
      },
    };
    const { read, write } = yield* servePolicy(auth);
    assert.equal((yield* read("acme", "read-secret")).status, 200);
    assert.equal((yield* read("other", "read-secret")).status, 200);
    assert.equal((yield* read("acme", "acme-read-secret")).status, 200);
    for (const token of ["acme-read-secret", "acme-admin-secret"]) {
      assert.equal((yield* read("other", token)).status, 403);
    }
    for (const token of ["read-secret", "acme-read-secret"]) {
      assert.equal((yield* write("acme", token, { schemaVersion: 1 })).status, 403);
    }
  }),
);

it.effect("lists a user's organizations only for the relay's internal token", () =>
  Effect.gen(function* () {
    const { request } = yield* servePolicy({
      verifyPlanaToken: makePlanaVerifier({
        "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "admin" },
      }),
      policySigningKey: Redacted.make("internal-relay-secret"),
      listUserOrganizations: (userId) =>
        Effect.succeed(
          userId === "user_acme" ? [{ id: "m1", organizationId: "acme", joinedAt: 123 }] : [],
        ),
    });
    const get = (userId: string, token?: string) =>
      request({
        url: `/v1/internal/users/${userId}/organizations`,
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      });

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
