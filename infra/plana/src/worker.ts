import { CloudflareD1 } from "@alchemy.run/better-auth/CloudflareD1";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { isPlainRecord } from "@t3tools/shared/managedPolicySettings";
import { PLANA_ENVIRONMENT_THEME } from "@t3tools/shared/planaTheme";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as PlanaAiGateway from "./aiGateway.ts";
import { makeAccountWebhookSender } from "./auth/accountWebhook.ts";
import { makeInfraEmailSender, makeLogEmailSender } from "./auth/email.ts";
import * as PlanaAuth from "./auth/planaAuth.ts";
import { makePlanaTokenVerifier } from "./auth/planaToken.ts";
import { PLANA_AUTH_RATE_LIMIT, guardAuthRateLimit } from "./auth/rateLimit.ts";
import * as PolicyHttp from "./http.ts";
import * as OrgPolicyObject from "./orgPolicyObject.ts";
import { companyFileBuckets } from "./projectFiles.ts";
import * as PolicyControlPlane from "./service.ts";

const DASHBOARD_ZONE = "planasolutions.ai";
const DEFAULT_EXECUTOR_MCP_URL = "https://executor-next.planasolutions.ai/mcp";

export const PlanaAuthDb = Cloudflare.D1.Database("PlanaAuthDb", { jurisdiction: "eu" });
export class PolicyApi extends Cloudflare.Worker<PolicyApi, {}>()("PlanaPolicyApi") {}

const decodeOrgTokensEnvExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        read: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
        admin: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
      }),
    ),
  ),
);
const decodeExecutorConnections = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NonEmptyString)),
);

const nonEmptyConfig = (name: string) =>
  Config.option(Config.String(name)).pipe(Effect.map(Option.filter((v) => v.trim().length > 0)));
const nonEmptyRedacted = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map(Option.filter((v) => Redacted.value(v).trim().length > 0)),
  );

function executorEndpoint(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(
      "PLANA_EXECUTOR_MCP_URL must be an HTTPS endpoint without credentials, query or fragment",
    );
  }
  return url.href;
}

export function executorOverlayForOrg(input: {
  readonly orgId: string;
  readonly orgScoped: boolean;
  readonly url: string;
  readonly connections: Readonly<Record<string, string>> | undefined;
}) {
  if (!input.orgScoped || !input.connections || !Object.hasOwn(input.connections, input.orgId))
    return undefined;
  const connection = input.connections[input.orgId];
  if (!connection) return undefined;
  const url = new URL(input.url);
  url.searchParams.set("connection", connection);
  return { url: url.href };
}

export function applyPlanaReadOverlay(
  document: ManagedPolicyDocument,
  options: { readonly executor?: { readonly url: string } },
): ManagedPolicyDocument {
  const existingThemes = document.themes ?? [];
  const themes = existingThemes.some((t) => t.id === PLANA_ENVIRONMENT_THEME.id)
    ? existingThemes
    : [PLANA_ENVIRONMENT_THEME, ...existingThemes];
  if (!options.executor) return { ...document, themes };

  const settings = { ...document.settings };
  // Parent settings must round-trip exactly. Keep unlocked siblings as defaults.
  function lock(parent: string, key: string, value: unknown) {
    const path = `${parent}.${key}`;
    for (const name of Object.keys(settings)) {
      if (name.startsWith(`${path}.`)) delete settings[name];
    }
    const entry = settings[parent];
    if (entry && isPlainRecord(entry.value)) {
      if (entry.locked) {
        settings[parent] = { locked: true, value: { ...entry.value, [key]: value } };
        delete settings[path];
        return;
      }
      delete settings[parent];
      for (const [field, sibling] of Object.entries(entry.value)) {
        settings[`${parent}.${field}`] ??= { value: sibling, locked: false };
      }
    }
    settings[path] = { value, locked: true };
  }
  settings.mcpGatewayEnabled = { value: true, locked: true };
  lock("mcpServers", "executor", {
    enabled: true,
    transport: { type: "http", url: options.executor.url, headers: [], alwaysLoad: true },
  });
  lock("mcpAppPages", "server", "executor");
  return { ...document, themes, settings };
}

export const layer = PolicyApi.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => ({
      name: stage === "prod" ? "plana-policy-api" : `plana-policy-api-${stage}`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      // Keep console/exception logs without recording per-request invocation URLs/headers.
      observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
      ...(stage === "prod"
        ? {
            domain: `policy.${DASHBOARD_ZONE}`,
            workersDev: false,
            routes: [
              { pattern: `dashboard.${DASHBOARD_ZONE}/api/plana-auth/*`, zoneName: DASHBOARD_ZONE },
            ],
          }
        : {}),
    })),
  ),
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const isProd = stage === "prod";
    const orgPolicyObjects = yield* OrgPolicyObject.OrgPolicyObject;
    const configuredAuthBaseUrl = yield* nonEmptyConfig("PLANA_AUTH_BASE_URL");
    const configuredAuthAudience = yield* nonEmptyConfig("PLANA_AUTH_AUDIENCE");
    const betterAuthApiKey = yield* nonEmptyRedacted("BETTER_AUTH_API_KEY");
    if (isProd && Option.isNone(configuredAuthBaseUrl)) {
      return yield* Effect.die("PLANA_AUTH_BASE_URL is required and must be non-empty in prod");
    }
    if (isProd && Option.isNone(configuredAuthAudience)) {
      return yield* Effect.die("PLANA_AUTH_AUDIENCE is required and must be non-empty in prod");
    }
    if (isProd && Option.isNone(betterAuthApiKey)) {
      return yield* Effect.die("BETTER_AUTH_API_KEY is required and must be non-empty in prod");
    }
    if (Option.isSome(betterAuthApiKey) && Option.isNone(configuredAuthBaseUrl)) {
      return yield* Effect.die(
        "PLANA_AUTH_BASE_URL must be set to the dashboard origin when BETTER_AUTH_API_KEY is configured",
      );
    }
    const authBaseUrl = Option.getOrElse(
      configuredAuthBaseUrl,
      () => `https://plana-policy-api-${stage}.planasolutions.workers.dev`,
    )
      .trim()
      .replace(/\/+$/, "");
    const authAudience = Option.getOrElse(
      configuredAuthAudience,
      () => `https://relay-${stage === "staging" ? "staging" : "dev"}.planasolutions.ai`,
    ).trim();

    const auth = yield* PlanaAuth.make({
      baseURL: authBaseUrl,
      audience: authAudience,
      sendEmail: Option.match(betterAuthApiKey, {
        onSome: makeInfraEmailSender,
        onNone: makeLogEmailSender,
      }),
      sendAccountEvent: makeAccountWebhookSender({
        relayUrl: Option.getOrUndefined(yield* nonEmptyConfig("PLANA_RELAY_URL")),
        secret: Option.getOrUndefined(yield* nonEmptyRedacted("PLANA_ACCOUNT_WEBHOOK_SECRET")),
      }),
      setupToken: Option.getOrUndefined(yield* nonEmptyRedacted("PLANA_AUTH_SETUP_TOKEN")),
    });

    const rawOrgTokens = yield* Config.option(Config.Redacted("PLANA_POLICY_ORG_TOKENS"));
    const orgTokens = Option.isSome(rawOrgTokens)
      ? yield* Exit.match(decodeOrgTokensEnvExit(Redacted.value(rawOrgTokens.value)), {
          // Drop decode error so its message cannot quote secret values.
          onFailure: () =>
            Effect.die(
              'PLANA_POLICY_ORG_TOKENS is not JSON shaped like {"<orgId>": {"read"?: "<token>", "admin"?: "<token>"}} with non-empty tokens',
            ),
          onSuccess: Effect.succeed,
        })
      : undefined;

    const rawExec = yield* Config.option(Config.String("PLANA_EXECUTOR_CONNECTIONS"));
    const executorConnections = Option.isSome(rawExec)
      ? yield* Exit.match(decodeExecutorConnections(rawExec.value), {
          onFailure: () =>
            Effect.die(
              "PLANA_EXECUTOR_CONNECTIONS must map organization IDs to scoped connection IDs",
            ),
          onSuccess: (map) => {
            const ids = Object.values(map);
            return ids.some((id) => id.trim() !== id) || new Set(ids).size !== ids.length
              ? Effect.die(
                  "Each organization needs a distinct Executor connection ID without surrounding whitespace",
                )
              : Effect.succeed(map);
          },
        })
      : undefined;

    const executorMcpUrl = executorEndpoint(
      Option.getOrElse(
        yield* nonEmptyConfig("PLANA_EXECUTOR_MCP_URL"),
        () => DEFAULT_EXECUTOR_MCP_URL,
      ).trim(),
    );

    const authRateLimit = yield* Cloudflare.RateLimit("PLANA_AUTH_RATE_LIMIT", {
      namespaceId: 2001,
      simple: { limit: PLANA_AUTH_RATE_LIMIT.limit, period: PLANA_AUTH_RATE_LIMIT.periodSeconds },
    });
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const withRuntime = <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
      Effect.provideService(effect, Alchemy.RuntimeContext, runtimeContext);
    const sandboxTokenKey = yield* nonEmptyRedacted("PLANA_SANDBOX_BACKUP_KEY");
    const bindCredentials = Effect.fn("PolicyWorker.bindCredentials")(function* (
      bucket: Cloudflare.R2.Bucket,
    ) {
      return withRuntime(yield* Cloudflare.R2.S3Credentials(bucket, { access: "read-write" }));
    });
    let backupConfig: PolicyHttp.PolicyHttpAuthConfig["backup"];
    let projectFilesConfig: PolicyHttp.PolicyHttpAuthConfig["projectFiles"];
    if (Option.isSome(sandboxTokenKey)) {
      const tokenKey = sandboxTokenKey.value;
      backupConfig = {
        tokenKey,
        getParentCredentials: yield* bindCredentials(
          yield* Cloudflare.R2.Bucket.ref("PlanaSandboxBackups", { stack: "PlanaSandboxWake" }),
        ),
      };
      const buckets = new Map<string, Effect.Effect<Cloudflare.R2.S3CredentialsValue>>();
      const writers = new Map<string, Cloudflare.R2.WriteBucketClient>();
      for (const { orgId, bucket } of yield* companyFileBuckets) {
        writers.set(orgId, yield* Cloudflare.R2.WriteBucket(bucket));
        buckets.set(orgId, yield* bindCredentials(bucket));
      }
      projectFilesConfig = {
        tokenKey,
        buckets,
        upload: (orgId, key, body) => {
          const writer = writers.get(orgId);
          if (!writer) return Effect.succeed(404);
          return writer
            .put(key, body, {
              onlyIf: new Headers({ "If-None-Match": "*" }),
              httpMetadata: {
                contentType: key.toLowerCase().endsWith(".pdf")
                  ? "application/pdf"
                  : "application/octet-stream",
              },
            })
            .pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.map((result) => (result === null ? 409 : 201)),
              Effect.orElseSucceed(() => 502),
            );
        },
      };
    }

    const aiGatewayBindings = (yield* PlanaAiGateway.EnabledAiGatewayProviders).includes(
      "anthropic",
    )
      ? yield* Effect.gen(function* () {
          const gw = yield* PlanaAiGateway.PlanaAiGateway;
          const runToken = yield* PlanaAiGateway.PlanaAiGatewayRunToken;
          return {
            accountId: yield* gw.accountId,
            gatewayId: yield* gw.gatewayId,
            token: yield* runToken.value,
          };
        })
      : undefined;

    const withAuthAdapter = <A>(
      run: (
        adapter: Awaited<Effect.Success<typeof auth.auth>["$context"]>["adapter"],
      ) => Promise<A>,
    ) =>
      auth.auth.pipe(
        Effect.flatMap((raw) => Effect.promise(() => raw.$context)),
        Effect.flatMap((ctx) => Effect.promise(() => run(ctx.adapter))),
        withRuntime,
        Effect.scoped,
      );

    const verifyPlanaToken = yield* makePlanaTokenVerifier({
      issuer: authBaseUrl,
      audience: authAudience,
    }).pipe(Effect.provideService(PlanaAuth.PlanaAuth, auth), withRuntime);

    const policyFetch = PolicyHttp.layer({
      verifyPlanaToken,
      resolveUserOrgRole: ({ userId, orgId }) =>
        withAuthAdapter((a) =>
          a.findOne<{ role: string }>({
            model: "member",
            where: [
              { field: "userId", value: userId },
              { field: "organizationId", value: orgId },
            ],
          }),
        ).pipe(Effect.map((m) => m?.role ?? null)),
      listUserOrganizations: (userId) =>
        withAuthAdapter((a) =>
          a.findMany<{ organizationId: string }>({
            model: "member",
            where: [{ field: "userId", value: userId }],
          }),
        ).pipe(Effect.map((ms) => ms.map((m) => m.organizationId))),
      policySigningKey: Option.getOrUndefined(yield* nonEmptyRedacted("PLANA_POLICY_SIGNING_KEY")),
      readToken: Option.getOrUndefined(yield* nonEmptyRedacted("PLANA_POLICY_READ_TOKEN")),
      orgTokens,
      overlayReadPolicy: Effect.fn("PolicyWorker.overlayReadPolicy")(function* (input) {
        const executor = executorOverlayForOrg({
          orgId: input.orgId,
          orgScoped: input.orgScoped,
          url: executorMcpUrl,
          connections: executorConnections,
        });
        const withOverlay = applyPlanaReadOverlay(input.document, executor ? { executor } : {});
        if (!aiGatewayBindings) return withOverlay;
        const [accountId, gatewayId, token] = yield* withRuntime(
          Effect.all([
            aiGatewayBindings.accountId,
            aiGatewayBindings.gatewayId,
            aiGatewayBindings.token,
          ]),
        );
        return PlanaAiGateway.applyAiGatewayPolicy(withOverlay, {
          accountId,
          gatewayId,
          gatewayToken: Redacted.value(token),
          orgId: input.orgId,
        });
      }),
      backup: backupConfig,
      projectFiles: projectFilesConfig,
    }).pipe(
      Layer.provide(
        PolicyControlPlane.layer.pipe(
          Layer.provide(OrgPolicyObject.layerPolicyStorage(orgPolicyObjects, runtimeContext)),
        ),
      ),
      HttpRouter.toHttpEffect,
      // Org ids may be up to 128 characters; router default cap of 100 would 404 them.
      Effect.provideService(HttpRouter.RouterConfig, { maxParamLength: 512 }),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { pathname } = new URL(request.url, "https://policy.plana.local");
        if (!pathname.startsWith(`${PlanaAuth.PLANA_AUTH_BASE_PATH}/`)) return yield* policyFetch;
        return yield* guardAuthRateLimit(request, pathname, {
          // Fail open so Cloudflare rate limiter outage does not block sign-ins (DB limiter still runs).
          allow: (key) =>
            withRuntime(authRateLimit.limit({ key })).pipe(
              Effect.map((r) => r.success),
              Effect.catch((e) =>
                Effect.logWarning("Plana auth rate limiter unavailable", {
                  error: e.message,
                }).pipe(Effect.as(true)),
              ),
            ),
          onAllow: auth.fetch,
        });
      }),
    };
  }).pipe(
    Effect.provide([
      OrgPolicyObject.layerObject,
      CloudflareD1(PlanaAuthDb),
      Cloudflare.Workers.RateLimitBinding,
      Cloudflare.R2.WriteBucketBinding,
    ]),
  ),
);

export default layer;
