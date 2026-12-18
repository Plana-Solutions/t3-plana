import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { CloudflareD1 } from "@alchemy.run/better-auth/CloudflareD1";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { PLANA_SHARED_CHATS, type ManagedPolicyDocument } from "@t3tools/contracts";
import { sandboxReleasePath, tracePath } from "@t3tools/contracts/sandbox";
import { PLANA_ENVIRONMENT_THEME } from "@t3tools/shared/planaTheme";
import { isPlainRecord } from "@t3tools/shared/managedPolicySettings";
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

import { sharedChats } from "./sharedChats.ts";
import * as SandboxReleases from "./sandboxReleases.ts";
import * as AgentTraces from "./agentTraces.ts";
import * as Braintrust from "./braintrust.ts";
import * as PlanaAiGateway from "./aiGateway.ts";
import { makeAccountWebhookSender } from "./auth/accountWebhook.ts";
import { makeResendEmailSender, makeLogEmailSender } from "./auth/email.ts";
import * as PlanaAuth from "./auth/planaAuth.ts";
import { makePlanaTokenVerifier } from "./auth/planaToken.ts";
import { PLANA_AUTH_RATE_LIMIT, guardAuthRateLimit } from "./auth/rateLimit.ts";
import * as PolicyHttp from "./http.ts";
import * as OrgPolicyObject from "./orgPolicyObject.ts";
import { companyFileBuckets } from "./projectFiles.ts";
import * as Clock from "effect/Clock";
import { workspacePath } from "@t3tools/shared/planaPolicyToken";
import { workspaceMcp, workspaceToken } from "./provisioning/workspace.ts";
import { fileApi } from "./provisioning/appFiles.ts";
import * as Provisioning from "./provisioning/workflow.ts";
import { decodeExecutorConnections, executorNextOrigin } from "./provisioning/model.ts";
import { readParent, uploadOriginal } from "./provisioning/parent.ts";
import {
  POLICY_PROD_DOMAIN,
  sandboxBackupCredentialsUrl,
  verifyBackupEnvironmentActive,
} from "./sandboxBackup.ts";
import {
  isEphemeralPreviewStage,
  policyStageOrigin,
  policyWorkersDevOrigin,
  relayPreviewOrigin,
} from "./stagePolicy.ts";
import * as PolicyControlPlane from "./service.ts";

const DASHBOARD_ZONE = "planasolutions.ai";

// Keep console/exception logs without recording per-request invocation URLs/headers.
const POLICY_WORKER_OBSERVABILITY = {
  enabled: true,
  logs: { enabled: true, invocationLogs: false },
} as const;

const OrgTokensEnvSchema = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      read: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
      admin: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
    }),
  ),
);
const decodeOrgTokensEnvExit = Schema.decodeUnknownExit(OrgTokensEnvSchema);

// The decode error is dropped because its message can quote the secret value.
const parseOrgTokens = Effect.fn("PolicyWorker.parseOrgTokens")(function* (
  raw: Option.Option<Redacted.Redacted<string>>,
) {
  if (Option.isNone(raw)) return undefined;
  const decoded = decodeOrgTokensEnvExit(Redacted.value(raw.value));
  if (Exit.isFailure(decoded)) {
    return yield* Effect.die(
      'PLANA_POLICY_ORG_TOKENS is not JSON shaped like {"<orgId>": {"read"?: "<token>", "admin"?: "<token>"}} with non-empty tokens',
    );
  }
  return decoded.value;
});

const parseExecutorConnections = Effect.fn("PolicyWorker.parseExecutorConnections")(function* (
  raw: Option.Option<string>,
) {
  if (Option.isNone(raw)) return undefined;
  const decoded = decodeExecutorConnections(raw.value);
  if (Exit.isFailure(decoded)) {
    return yield* Effect.die(
      "PLANA_EXECUTOR_CONNECTIONS must map organization IDs to scoped connection IDs",
    );
  }
  const ids = Object.values(decoded.value);
  if (ids.some((id) => id.trim() !== id) || new Set(ids).size !== ids.length) {
    return yield* Effect.die(
      "Each organization needs a distinct Executor connection ID without surrounding whitespace",
    );
  }
  return decoded.value;
});

const DEFAULT_EXECUTOR_MCP_URL = executorNextOrigin + "/mcp";

export class PolicyApi extends Cloudflare.Worker<PolicyApi, {}>()("PlanaPolicyApi") {}

const nonEmptyStringConfig = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value) => value.trim().length > 0)),
  );

const nonEmptyRedactedConfig = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map(Option.filter((value) => Redacted.value(value).trim().length > 0)),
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

/**
 * Overlays server-owned read-only defaults onto an org policy:
 * 1. Plana's bundled `"plana"` theme (unless the org published its own `"plana"` theme).
 * 2. Locked Executor MCP server (`settings.mcpServers.executor`) and `mcpAppPages.server` when configured.
 */
export function applyPlanaReadOverlay(
  document: ManagedPolicyDocument,
  options: { readonly executor?: { readonly url: string; readonly token?: string } },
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
    transport: {
      type: "http",
      url: options.executor.url,
      headers: options.executor.token
        ? [{ name: "Authorization", value: "Bearer " + options.executor.token, sensitive: true }]
        : [],
      alwaysLoad: true,
    },
  });
  lock("mcpAppPages", "server", "executor");
  return { ...document, themes, settings };
}

export const layer = PolicyApi.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage, name }) => ({
      name:
        stage === "prod"
          ? "plana-policy-api"
          : name === "PlanaPolicy"
            ? `plana-policy-api-${stage}`
            : `${name.toLowerCase()}-${stage}`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      observability: POLICY_WORKER_OBSERVABILITY,
      ...(stage === "prod"
        ? {
            domain: POLICY_PROD_DOMAIN,
            workersDev: false,
            // Sign-in is served from the dashboard host too, so its cookie is first-party there.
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
    const isPreview = isEphemeralPreviewStage(stage);
    const feedUrl = new URL(sandboxReleasePath, yield* sandboxBackupCredentialsUrl(stage)).href;
    const releases = yield* Cloudflare.R2.ReadBucket(yield* SandboxReleases.bucket);
    const orgPolicyObjects = yield* OrgPolicyObject.OrgPolicyObject;
    // Ephemeral preview stages inherit Infisical's dev environment for Cloudflare/AI keys only;
    // never bind dev auth URLs, Resend credentials, webhooks, or customer provisioning onto them.
    const configuredAuthBaseUrl = isPreview
      ? Option.none<string>()
      : yield* nonEmptyStringConfig("PLANA_AUTH_BASE_URL");
    const configuredAuthAudience = isPreview
      ? Option.none<string>()
      : yield* nonEmptyStringConfig("PLANA_AUTH_AUDIENCE");
    const resendKey = isPreview
      ? Option.none<Redacted.Redacted<string>>()
      : yield* nonEmptyRedactedConfig("RESEND_API_KEY");
    const emailFrom = isPreview
      ? Option.none<string>()
      : yield* nonEmptyStringConfig("AUTH_EMAIL_FROM");
    const recipients = isPreview
      ? Option.none<string>()
      : yield* nonEmptyStringConfig("AUTH_EMAIL_RECIPIENTS");
    if (isProd && Option.isNone(configuredAuthBaseUrl)) {
      return yield* Effect.die("PLANA_AUTH_BASE_URL is required and must be non-empty in prod");
    }
    if (isProd && Option.isNone(configuredAuthAudience)) {
      return yield* Effect.die("PLANA_AUTH_AUDIENCE is required and must be non-empty in prod");
    }
    const deliveryEnabled =
      isProd || Option.isSome(resendKey) || Option.isSome(emailFrom) || Option.isSome(recipients);
    let sendEmail = makeLogEmailSender();
    if (deliveryEnabled) {
      if (
        Option.isNone(resendKey) ||
        Option.isNone(emailFrom) ||
        Option.isNone(configuredAuthBaseUrl)
      ) {
        return yield* Effect.die(
          "Email delivery requires RESEND_API_KEY, AUTH_EMAIL_FROM and the dashboard origin in PLANA_AUTH_BASE_URL",
        );
      }
      const allowed = new Set(
        Option.getOrElse(recipients, () => "")
          .toLowerCase()
          .split(",")
          .map((address) => address.trim())
          .filter(Boolean),
      );
      if (!isProd && !allowed.size) {
        return yield* Effect.die(
          "Set AUTH_EMAIL_RECIPIENTS to approved test addresses outside prod",
        );
      }
      sendEmail = makeResendEmailSender({
        apiKey: resendKey.value,
        from: emailFrom.value,
        ...(!isProd && { recipients: allowed }),
      });
    }
    const authBaseUrl = Option.getOrElse(configuredAuthBaseUrl, () => policyWorkersDevOrigin(stage))
      .trim()
      .replace(/\/+$/, "");
    const defaultAuthAudience = isPreview
      ? relayPreviewOrigin(stage)
      : stage === "staging"
        ? "https://relay-staging.planasolutions.ai"
        : "https://relay-dev.planasolutions.ai";
    const authAudience = Option.getOrElse(configuredAuthAudience, () => defaultAuthAudience).trim();
    // Ephemeral previews bind only per-stage derived secrets supplied by safe-deploy.ts so master
    // preview keys never enter Worker bindings and Policy + Relay share matching PR-scoped secrets.
    const policySigningKey = isPreview
      ? yield* nonEmptyRedactedConfig("PLANA_PREVIEW_STAGE_POLICY_SIGNING_KEY")
      : yield* nonEmptyRedactedConfig("PLANA_POLICY_SIGNING_KEY");
    const readToken = isPreview
      ? Option.none<Redacted.Redacted<string>>()
      : yield* nonEmptyRedactedConfig("PLANA_POLICY_READ_TOKEN");
    const orgTokens = isPreview
      ? undefined
      : yield* parseOrgTokens(yield* Config.option(Config.Redacted("PLANA_POLICY_ORG_TOKENS")));
    const executorConnections = isPreview
      ? undefined
      : yield* parseExecutorConnections(
          yield* Config.option(Config.String("PLANA_EXECUTOR_CONNECTIONS")),
        );
    const executorMcpUrl = executorEndpoint(
      Option.getOrElse(
        yield* nonEmptyStringConfig("PLANA_EXECUTOR_MCP_URL"),
        () => DEFAULT_EXECUTOR_MCP_URL,
      ).trim(),
    );

    const authRateLimit = yield* Cloudflare.RateLimit("PLANA_AUTH_RATE_LIMIT", {
      namespaceId: 2001,
      simple: {
        limit: PLANA_AUTH_RATE_LIMIT.limit,
        period: PLANA_AUTH_RATE_LIMIT.periodSeconds,
      },
    });
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    // Fails open: a Cloudflare rate limiter outage must not lock out sign-ins; BetterAuth's DB limiter still runs.
    // Prefix with stage so dev/preview traffic never consumes prod's shared namespace 2001 budget.
    const allowAuthRequest = (key: string): Effect.Effect<boolean> =>
      authRateLimit.limit({ key: `${stage}:${key}` }).pipe(
        Effect.map((result) => result.success),
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.catch((error) =>
          Effect.logWarning("Plana auth rate limiter unavailable", { error: error.message }).pipe(
            Effect.as(true),
          ),
        ),
      );
    const parentToken = isPreview
      ? undefined
      : Option.getOrUndefined(yield* nonEmptyRedactedConfig("PLANA_PARENT_READER"));
    const appFilesToken = isPreview
      ? undefined
      : Option.getOrUndefined(yield* nonEmptyRedactedConfig("PLANA_PROVISION_INFISICAL_TOKEN"));
    const provisioningConfig = isPreview ? null : yield* Provisioning.loadProvisioningConfig;
    const provisioningEnabled = provisioningConfig !== null;
    const fileDb = yield* Cloudflare.D1.QueryDatabase(yield* Provisioning.PlanaAuthDb);
    const runtimeFor = Effect.fn("PolicyWorker.runtimeFor")(function* (orgId: string) {
      const current = yield* orgPolicyObjects
        .jurisdiction("eu")
        .getByName(orgId)
        .getRuntime()
        .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
      return current?.orgId === orgId && current.stage === stage ? current : null;
    });
    const filesTokenKey = isPreview
      ? Option.none<Redacted.Redacted<string>>()
      : yield* nonEmptyRedactedConfig("PLANA_FILES_SIGNING_KEY");
    const sandboxTokenKey = isPreview
      ? yield* nonEmptyRedactedConfig("PLANA_PREVIEW_STAGE_SANDBOX_BACKUP_KEY")
      : yield* nonEmptyRedactedConfig("PLANA_SANDBOX_BACKUP_KEY");
    const bindCredentials = Effect.fn("PolicyWorker.bindCredentials")(function* (
      bucket: Cloudflare.R2.Bucket,
    ) {
      return (yield* Cloudflare.R2.S3Credentials(bucket, { access: "read-write" })).pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      );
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
        verifyEnvironmentActive: (environmentId) =>
          verifyBackupEnvironmentActive(fileDb, environmentId).pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
          ),
      };
    }
    const braintrust = yield* Braintrust.projectForStage(stage);
    const filesKey = Option.orElse(sandboxTokenKey, () => filesTokenKey);
    if (Option.isSome(filesKey)) {
      const buckets = new Map<string, Effect.Effect<Cloudflare.R2.S3CredentialsValue>>();
      const writers = new Map<string, Cloudflare.R2.WriteBucketClient>();
      for (const { orgId, bucket } of yield* companyFileBuckets) {
        writers.set(orgId, yield* Cloudflare.R2.WriteBucket(bucket));
        buckets.set(orgId, yield* bindCredentials(bucket));
      }
      const resolve = Effect.fn("PolicyWorker.resolveParent")(function* (orgId: string) {
        const current = yield* runtimeFor(orgId);
        if (!current) return undefined;
        const parent = parentToken && (yield* readParent(current, parentToken));
        if (!parent) return yield* Effect.fail("unavailable" as const);
        return parent;
      });
      projectFilesConfig = {
        tokenKey: filesKey.value,
        buckets,
        resolve,
        upload: Effect.fn("PolicyWorker.upload")(function* (orgId, key, body) {
          const contentType = key.toLowerCase().endsWith(".pdf")
            ? "application/pdf"
            : "application/octet-stream";
          const writer = writers.get(orgId);
          if (!writer) {
            const parent = yield* resolve(orgId).pipe(Effect.orElseSucceed(() => undefined));
            return parent ? yield* uploadOriginal(parent, key, body, contentType) : 503;
          }
          return yield* writer
            .put(key, body, {
              onlyIf: new Headers({ "If-None-Match": "*" }),
              httpMetadata: { contentType },
            })
            .pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.map((result) => (result === null ? 409 : 201)),
              Effect.orElseSucceed(() => 502),
            );
        }),
      };
    }

    const provisioning = yield* Provisioning.make(
      stage,
      provisioningEnabled,
      executorConnections,
      projectFilesConfig ? parentToken : undefined,
      new Set(projectFilesConfig?.buckets.keys()),
      appFilesToken,
    );
    const runSetup = Effect.runPromiseWith(yield* Effect.context<never>());
    const sendAccountEvent = makeAccountWebhookSender({
      relayUrl: isPreview
        ? undefined
        : Option.getOrUndefined(yield* nonEmptyStringConfig("PLANA_RELAY_URL")),
      secret: isPreview
        ? undefined
        : Option.getOrUndefined(yield* nonEmptyRedactedConfig("PLANA_ACCOUNT_WEBHOOK_SECRET")),
    });
    const auth = yield* PlanaAuth.make({
      baseURL: authBaseUrl,
      setup: {
        stage,
        email: deliveryEnabled,
        provisioning: (...args) => runSetup(provisioning.command(...args)),
        files: (orgId) => projectFilesConfig?.buckets.has(orgId) ?? false,
        executor: (orgId) => !!executorConnections && Object.hasOwn(executorConnections, orgId),
      },
      audience: authAudience,
      sendEmail,
      sendAccountEvent,
      setupToken: isPreview
        ? undefined
        : Option.getOrUndefined(yield* nonEmptyRedactedConfig("PLANA_AUTH_SETUP_TOKEN")),
    });
    const enabledAiGatewayProviders = yield* PlanaAiGateway.EnabledAiGatewayProviders;
    const aiGatewayBindings =
      enabledAiGatewayProviders.length > 0
        ? yield* Effect.gen(function* () {
            const aiGateway = yield* PlanaAiGateway.PlanaAiGateway;
            const aiGatewayRunToken = yield* PlanaAiGateway.PlanaAiGatewayRunToken;
            return {
              accountId: yield* aiGateway.accountId,
              gatewayId: yield* aiGateway.gatewayId,
              token: yield* aiGatewayRunToken.value,
              anthropic: enabledAiGatewayProviders.includes("anthropic"),
              azureOpenAi: enabledAiGatewayProviders.includes("azure-openai")
                ? PlanaAiGateway.PLANA_AZURE_OPENAI
                : undefined,
            };
          })
        : undefined;

    const appLayer = PolicyControlPlane.layer.pipe(
      Layer.provide(OrgPolicyObject.layerPolicyStorage(orgPolicyObjects, runtimeContext)),
    );

    // Remember successful writes only. A cold isolate can safely replay the insert.
    const issuedRevisions = new Set<string>();
    const overlayReadPolicy = Effect.fn("PolicyWorker.overlayReadPolicy")(function* (input: {
      readonly orgId: string;
      readonly document: ManagedPolicyDocument;
      readonly orgScoped: boolean;
      readonly sandboxUser?: string;
      readonly agentTraces: boolean;
      readonly traceHistory: boolean;
      readonly supportsLockedModel: boolean;
    }) {
      const runtime =
        input.orgScoped && !Object.hasOwn(executorConnections ?? {}, input.orgId)
          ? yield* runtimeFor(input.orgId)
          : null;
      const legacy =
        input.orgScoped && executorConnections && Object.hasOwn(executorConnections, input.orgId)
          ? executorConnections[input.orgId]
          : undefined;
      if (legacy && !(yield* provisioning.legacyAvailable(legacy)))
        return yield* Effect.die("Duplicate Executor connection");
      const executor =
        runtime?.hasWorkspaceGrant && input.sandboxUser && Option.isSome(policySigningKey)
          ? {
              url: policyStageOrigin(stage) + workspacePath,
              token: yield* workspaceToken(
                policySigningKey.value,
                { orgId: input.orgId, userId: input.sandboxUser },
                yield* Clock.currentTimeMillis,
              ),
            }
          : executorOverlayForOrg({
              orgId: input.orgId,
              orgScoped: input.orgScoped,
              url: runtime ? (runtime.nextOrigin ?? executorNextOrigin) + "/mcp" : executorMcpUrl,
              connections: runtime
                ? { [input.orgId]: runtime.executor.connection }
                : executorConnections,
            });
      let document = input.document;
      if (input.sandboxUser) {
        document = {
          ...document,
          limits: {
            ...document.limits,
            updates: {
              mode: document.limits?.updates?.mode ?? "auto",
              feedUrl,
              allowNightly: false,
            },
          },
        };
      }
      if (braintrust && input.orgScoped && input.agentTraces) {
        const view = Braintrust.applyBraintrustPolicy(
          document,
          yield* Braintrust.refreshProject(braintrust, input.orgId),
          input.orgId,
          input.traceHistory,
        );
        document = view.document;
        const revision = document.agentTraceRevision;
        if (
          input.traceHistory &&
          braintrust.reader &&
          revision &&
          document.limits?.telemetry !== false &&
          !issuedRevisions.has(revision)
        ) {
          yield* orgPolicyObjects
            .jurisdiction("eu")
            .getByName(input.orgId)
            .rememberPrompts(revision, view.versions)
            .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
          if (issuedRevisions.size >= 256) issuedRevisions.clear();
          issuedRevisions.add(revision);
        }
      }
      const withOverlay = applyPlanaReadOverlay(
        document,
        executor === undefined ? {} : { executor },
      );
      const reporting = runtime?.reportingId ? { reportingId: runtime.reportingId } : {};
      if (aiGatewayBindings === undefined) {
        return { document: withOverlay, ...reporting };
      }
      const [accountId, gatewayId, token] = yield* Effect.all([
        aiGatewayBindings.accountId,
        aiGatewayBindings.gatewayId,
        aiGatewayBindings.token,
      ]).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
      return {
        ...reporting,
        document: PlanaAiGateway.applyAiGatewayPolicy(withOverlay, {
          accountId,
          gatewayId,
          gatewayToken: Redacted.value(token),
          orgId: input.orgId,
          anthropic: aiGatewayBindings.anthropic,
          supportsLockedModel: input.supportsLockedModel,
          ...(aiGatewayBindings.azureOpenAi === undefined
            ? {}
            : { azureOpenAi: aiGatewayBindings.azureOpenAi }),
        }),
      };
    });

    const verifyPlanaToken = yield* makePlanaTokenVerifier({
      issuer: authBaseUrl,
      audience: authAudience,
    }).pipe(
      Effect.provideService(PlanaAuth.PlanaAuth, auth),
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
    );
    const listUserOrganizations = Effect.fn("PolicyWorker.listUserOrganizations")(
      function* (userId: string) {
        const context = yield* auth.auth.pipe(
          Effect.flatMap((raw) => Effect.promise(() => raw.$context)),
        );
        const members = yield* Effect.promise(() =>
          context.adapter.findMany<{ id: string; organizationId: string; createdAt: Date }>({
            model: "member",
            where: [{ field: "userId", value: userId }],
          }),
        );
        return members.map(({ id, organizationId, createdAt }) => ({
          id,
          organizationId,
          joinedAt: createdAt.getTime(),
        }));
      },
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      Effect.scoped,
    );

    const resolveUserOrgRole = Effect.fn("PolicyWorker.resolveUserOrgRole")(
      function* ({ userId, orgId }: { readonly userId: string; readonly orgId: string }) {
        const context = yield* auth.auth.pipe(
          Effect.flatMap((raw) => Effect.promise(() => raw.$context)),
        );
        const member = yield* Effect.promise(() =>
          context.adapter.findOne<{ role: string }>({
            model: "member",
            where: [
              { field: "userId", value: userId },
              { field: "organizationId", value: orgId },
            ],
          }),
        );
        return member?.role ?? null;
      },
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      Effect.scoped,
    );

    const policyFetch = PolicyHttp.layer({
      verifyPlanaToken,
      resolveUserOrgRole,
      listUserOrganizations,
      canInspect: (userId) =>
        auth.canInspect(userId).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext)),
      policySigningKey: Option.getOrUndefined(policySigningKey),
      readToken: Option.getOrUndefined(readToken),
      orgTokens,
      overlayReadPolicy,
      backup: backupConfig,
      projectFiles: projectFilesConfig,
    }).pipe(
      Layer.provide(appLayer),
      HttpRouter.toHttpEffect,
      // Org ids may be up to 128 characters; the router's default cap of 100 would 404 them.
      Effect.provideService(HttpRouter.RouterConfig, { maxParamLength: 512 }),
    );

    const chats = Option.isSome(filesKey)
      ? sharedChats({
          sendAccountEvent,
          auth,
          key: filesKey.value,
          db: yield* Cloudflare.D1.QueryDatabase(yield* Provisioning.PlanaAuthDb),
          origin: authBaseUrl,
          stage,
          zone: yield* Config.String("RELAY_TUNNEL_ZONE_NAME").pipe(
            Config.withDefault(DASHBOARD_ZONE),
          ),
        })
      : undefined;
    const fetch = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { pathname } = new URL(request.url, "https://policy.plana.local");
      if (pathname === workspacePath && Option.isSome(policySigningKey))
        return yield* workspaceMcp(policySigningKey.value, resolveUserOrgRole, (id) =>
          orgPolicyObjects
            .jurisdiction("eu")
            .getByName(id)
            .workspaceAccess(id, stage)
            .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext)),
        ).pipe(Effect.provide(FetchHttpClient.layer));
      if (pathname === "/v1/app-files" && appFilesToken)
        return yield* fileApi(fileDb, stage, appFilesToken, runtimeFor).pipe(
          Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        );
      if (
        chats &&
        (pathname === "/v1/internal/share-chat" ||
          pathname === PLANA_SHARED_CHATS ||
          pathname.startsWith(PLANA_SHARED_CHATS + "/"))
      )
        return yield* chats;
      if (pathname.startsWith(sandboxReleasePath + "/") && Option.isSome(filesKey)) {
        return yield* SandboxReleases.serve(
          request,
          pathname,
          filesKey.value,
          resolveUserOrgRole,
          releases,
        ).pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
      }
      if (pathname === tracePath && braintrust && Option.isSome(filesKey)) {
        return yield* AgentTraces.ingest(
          request,
          filesKey.value,
          braintrust,
          resolveUserOrgRole,
          (orgId, revisions) =>
            orgPolicyObjects
              .jurisdiction("eu")
              .getByName(orgId)
              .promptVersions(revisions)
              .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext)),
        ).pipe(Effect.provide(appLayer));
      }
      return pathname.startsWith(`${PlanaAuth.PLANA_AUTH_BASE_PATH}/`)
        ? yield* guardAuthRateLimit(request, pathname, {
            allow: allowAuthRequest,
            onAllow: auth.fetch,
          })
        : yield* policyFetch;
    });

    return { fetch };
  }).pipe(
    Effect.provide([
      Provisioning.layer,
      CloudflareD1(Provisioning.PlanaAuthDb),
      Cloudflare.Workers.RateLimitBinding,
      Cloudflare.R2.ReadBucketBinding,
      Cloudflare.R2.WriteBucketBinding,
    ]),
  ),
);

export default layer;
