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
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import executorStack from "../alchemy.run.ts";

// Keep local infra/executor/.env out of offline stack fixtures; ProcessEnv still provides test env.
vi.mock("alchemy/Secrets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("alchemy/Secrets")>();
  return { ...actual, DotEnv: () => Layer.empty };
});

const offlineServices = Layer.mergeAll(
  AlchemyContextLive.pipe(Layer.provideMerge(PlatformServices)),
  Layer.succeed(AuthProviders, {}),
  Layer.succeed(SuppressMissingProviderConfig, true),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("executor-stack-compilation-must-not-call-cloud-api")),
  ),
);

const replaceProcessEnv = (env: Record<string, string>) => {
  const previous = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key !== "PATH" && key !== "HOME") {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
  }
  return previous;
};

const restoreProcessEnv = (previous: NodeJS.ProcessEnv) => {
  for (const key of Object.keys(process.env)) {
    if (!(key in previous)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(previous)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
};

// Snapshot and replace process.env around each offline stack compile because
// stackConfigLayer appends ProcessEnv() at the end of every stack's secrets chain.
const withIsolatedEnv = <A, E, R>(env: Record<string, string>, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => replaceProcessEnv(env)),
    () => effect,
    (previous) => Effect.sync(() => restoreProcessEnv(previous)),
  );

const decodeFirewallProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    rules: Schema.Array(
      Schema.Struct({
        direction: Schema.String,
        protocol: Schema.String,
        port: Schema.String,
      }),
    ),
  }),
);

const decodeBackupBucketProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    jurisdiction: Schema.String,
    locks: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        enabled: Schema.Boolean,
        condition: Schema.Struct({
          type: Schema.String,
          maxAgeSeconds: Schema.Number,
        }),
      }),
    ),
  }),
);

const decodeWorkerProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    workersDev: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeDnsProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    name: Schema.String,
    proxied: Schema.Boolean,
  }),
);

const decodeAccessApplicationProps = Schema.decodeUnknownEffect(
  Schema.Struct({
    destinations: Schema.Array(Schema.Struct({ type: Schema.String, uri: Schema.String })),
    policies: Schema.Array(
      Schema.Struct({
        decision: Schema.String,
        include: Schema.Array(Schema.Unknown),
      }),
    ),
  }),
);

const PROTECTED_IN_PROD = [
  "AuthSecret",
  "EncryptionKey",
  "AuthSecretCopy",
  "EncryptionKeyCopy",
  "ExecutorData",
  "ExecutorBackups",
] as const;

it.effect(
  "PlanaExecutor compiles offline with full provider coverage, prod protection locks, and locked-down firewall",
  () =>
    Effect.gen(function* () {
      for (const stage of ["prod", "dev"] as const) {
        const label = `PlanaExecutor(${stage})`;
        const compiled = yield* withIsolatedEnv(
          {
            EXECUTOR_BACKUP_ALERT_WEBHOOK_URL: "https://hooks.example.test/executor-backups",
          },
          executorStack.pipe(Effect.provide(offlineServices), Effect.provideService(Stage, stage)),
        );

        const resources = Object.values(compiled.resources);
        assert.isAbove(resources.length, 0, `${label}: expected declared resources`);

        for (const resource of resources) {
          const provider = yield* tryFindProviderRegistrationByType(resource.Type).pipe(
            Effect.provideContext(compiled.services),
          );
          assert.isTrue(
            Option.isSome(provider),
            `${label}: missing provider for ${resource.Type} (${resource.FQN})`,
          );
        }

        for (const id of PROTECTED_IN_PROD) {
          const resource = resources.find((entry) => entry.LogicalId === id);
          assert.isDefined(resource, `${label}: missing ${id}`);
          assert.equal(
            resource?.RemovalPolicy,
            stage === "prod" ? "protect" : "destroy",
            `${label}: ${id} RemovalPolicy`,
          );
        }

        const backups = resources.find((entry) => entry.LogicalId === "ExecutorBackups");
        const backupsProps = yield* decodeBackupBucketProps(backups?.Props);
        assert.equal(backupsProps.jurisdiction, "eu");
        if (stage === "prod") {
          assert.deepEqual(backupsProps.locks, [
            {
              id: "retain",
              enabled: true,
              condition: { type: "Age", maxAgeSeconds: 30 * 86_400 },
            },
          ]);
        } else {
          assert.deepEqual(backupsProps.locks, []);
        }

        const firewall = resources.find((entry) => entry.LogicalId === "ExecutorFirewall");
        const firewallProps = yield* decodeFirewallProps(firewall?.Props);
        assert.deepEqual(
          firewallProps.rules,
          [{ direction: "in", protocol: "tcp", port: "22" }],
          `${label}: only SSH port 22 may be open on the public firewall`,
        );

        const monitor = resources.find((entry) => entry.LogicalId === "ExecutorBackupMonitor");
        const monitorProps = yield* decodeWorkerProps(monitor?.Props);
        assert.equal(monitorProps.workersDev, false, `${label}: backup monitor must stay private`);

        const dns = resources.find((entry) => entry.LogicalId === "ExecutorDns");
        const dnsProps = yield* decodeDnsProps(dns?.Props);
        assert.equal(
          dnsProps.name,
          stage === "prod"
            ? "executor-next.planasolutions.ai"
            : "executor-dev-dev.planasolutions.ai",
        );
        assert.isTrue(dnsProps.proxied);

        const serviceToken = resources.find(
          (entry) => entry.LogicalId === "ExecutorProvisioningAccessToken",
        );
        assert.isDefined(serviceToken, `${label}: missing ExecutorProvisioningAccessToken`);
        const settingsAccess = resources.find(
          (entry) => entry.LogicalId === "ExecutorAccessProvisioningSettings",
        );
        const settingsAccessProps = yield* decodeAccessApplicationProps(settingsAccess?.Props);
        assert.deepEqual(
          settingsAccessProps.destinations,
          [
            { type: "public", uri: `${dnsProps.name}/dashboard/api/apps-host/apps/*/settings` },
            { type: "public", uri: `${dnsProps.name}/dashboard/api/apps-host/apps/*/settings/*` },
          ],
          `${label}: app settings Access policy must cover settings and settings subpaths`,
        );
        assert.deepEqual(
          settingsAccessProps.policies.map((policy) => policy.decision),
          ["non_identity", "allow"],
          `${label}: app settings Access policy must allow both provisioning service token and Plana humans`,
        );
      }
    }),
);

it.effect("PlanaExecutor rejects non-canonical stage aliases like pr--1 and pr-1-", () =>
  Effect.gen(function* () {
    for (const invalidStage of ["pr--1", "pr-1-", "-dev", "pr-66"] as const) {
      const exit = yield* Effect.exit(
        withIsolatedEnv(
          {
            EXECUTOR_BACKUP_ALERT_WEBHOOK_URL: "https://hooks.example.test/executor-backups",
          },
          executorStack.pipe(
            Effect.provide(offlineServices),
            Effect.provideService(Stage, invalidStage),
          ),
        ),
      );
      assert.isTrue(exit._tag === "Failure", `expected ${invalidStage} to fail`);
    }
  }),
);
