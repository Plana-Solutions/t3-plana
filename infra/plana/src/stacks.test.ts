import * as FileSystem from "effect/FileSystem";
import { assert, it } from "@effect/vitest";
import { AuthProviders, Stage } from "alchemy";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { SuppressMissingProviderConfig } from "alchemy/Auth/Profile";
import { tryFindProviderRegistrationByType } from "alchemy/Provider";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import policyStack from "../alchemy.run.ts";
import ciStack from "../ci.run.ts";
import sandboxWakeStack from "../sandboxWake.run.ts";

vi.mock("./stackSecrets.ts", () => ({ planaStackSecrets: () => [] }));

// Alchemy deploys from infra/plana. Vitest also runs these tests from the repo root.
const migrationPath = (path: string) =>
  path.replace(/^(?:.*\/)?((?:org-policy-)?migrations(?:\/.*)?)$/, `${import.meta.dirname}/../$1`);
const migrations = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) => ({
    ...fs,
    readDirectory: (path: string, options?: Parameters<typeof fs.readDirectory>[1]) =>
      fs.readDirectory(migrationPath(path), options),
    readFileString: (path: string, encoding?: string) =>
      fs.readFileString(migrationPath(path), encoding),
  })),
).pipe(Layer.provide(PlatformServices));

const offlineServices = Layer.mergeAll(
  AlchemyContextLive.pipe(Layer.provideMerge(PlatformServices)),
  Layer.succeed(AuthProviders, {}),
  Layer.succeed(SuppressMissingProviderConfig, true),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("stack-compilation-must-not-call-cloud-api")),
  ),
);

it.effect(
  "scopes the production deploy identity to this repository and its main deploy workflows",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("DEPOT_ORG_ID", "org-synthetic-test");
      try {
        const compile = (stage: string) =>
          ciStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, stage));
        const compiled = yield* compile("prod");
        const identity = Object.values(compiled.resources).find(
          (r) => r.LogicalId === "DeployIdentity",
        );
        assert.deepInclude(identity?.Props, {
          oidcAuth: {
            oidcDiscoveryUrl: "https://identity.depot.dev",
            boundIssuer: "https://identity.depot.dev",
            boundAudiences: ["infisical"],
            boundClaims: {
              org_id: "org-synthetic-test",
              repository_owner: "Plana-Solutions",
              repository: "Plana-Solutions/t3-plana",
              ref: "refs/heads/main",
              event_name: "workflow_run,workflow_dispatch",
              workflow: ".depot/workflows/deploy.yml,.depot/workflows/deploy-web.yml",
            },
            accessTokenTTL: 900,
            accessTokenMaxTTL: 900,
          },
        });
        assert.isTrue(yield* Effect.isFailure(compile("dev").pipe(Effect.sandbox)));
      } finally {
        vi.unstubAllEnvs();
      }
    }),
);

it.effect("retains the EU sandbox backups and keeps the wake worker private", () =>
  Effect.gen(function* () {
    vi.stubEnv("DAYTONA_SANDBOX_WAKE_API_KEY", "daytona-synthetic-test");
    vi.stubEnv("PLANA_SANDBOX_PROVISIONING", "off");
    try {
      for (const stage of ["prod", "dev"]) {
        const compiled = yield* sandboxWakeStack.pipe(
          Effect.provide(offlineServices),
          Effect.provideService(Stage, stage),
        );
        const resources = Object.values(compiled.resources);
        for (const resource of resources) {
          const provider = yield* tryFindProviderRegistrationByType(resource.Type).pipe(
            Effect.provideContext(compiled.services),
          );
          assert.isTrue(Option.isSome(provider), resource.FQN);
        }
        const backups = resources.find((r) => r.LogicalId === "PlanaSandboxBackups");
        assert.equal(backups?.RemovalPolicy, "retain");
        assert.deepInclude(backups?.Props, { jurisdiction: "eu" });
        assert.deepInclude(resources.find((r) => r.LogicalId === "SandboxWake")?.Props, {
          workersDev: false,
        });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }),
);

it.effect("only production claims the live dashboard sign-in route", () =>
  Effect.gen(function* () {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "0".repeat(32));
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "cf-synthetic-test");
    vi.stubEnv("PLANA_AI_GATEWAY_PROVIDERS", "none");
    vi.stubEnv("PLANA_SANDBOX_BACKUP_KEY", "synthetic-sandbox-key");
    vi.stubEnv("PLANA_FILE_ORGS", '["org_test"]');
    try {
      for (const stage of ["dev", "prod"]) {
        const prod = stage === "prod";
        vi.stubEnv("PLANA_AUTH_BASE_URL", prod ? "https://dashboard.planasolutions.ai" : undefined);
        vi.stubEnv("PLANA_AUTH_AUDIENCE", prod ? "https://relay.planasolutions.ai" : undefined);
        vi.stubEnv("RESEND_API_KEY", prod ? "synthetic-resend-key" : undefined);
        vi.stubEnv("AUTH_EMAIL_FROM", prod ? "Plana <auth@planasolutions.ai>" : undefined);
        const compiled = yield* policyStack.pipe(
          Effect.provide(Layer.merge(offlineServices, migrations)),
          Effect.provideService(Stage, stage),
        );
        const resources = Object.values(compiled.resources);
        const worker = resources.find((r) => r.LogicalId === "PlanaPolicyApi");
        assert.isDefined(worker);
        assert.isTrue(
          Object.values(compiled.actions).some((action) => action.Type === "BetterAuth.Migrate"),
        );
        assert.isFalse(resources.some((r) => r.LogicalId === "PlanaAiGatewayRunToken"));
        if (prod) {
          assert.deepInclude(worker?.Props, {
            domain: "policy.planasolutions.ai",
            workersDev: false,
            routes: [
              {
                pattern: "dashboard.planasolutions.ai/api/plana-auth/*",
                zoneName: "planasolutions.ai",
              },
            ],
          });
        } else {
          assert.notProperty(worker?.Props, "domain");
          assert.notProperty(worker?.Props, "routes");
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }),
);
