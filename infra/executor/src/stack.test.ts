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

import executorStack from "../alchemy.run.ts";

// Do not read real Infisical or dotenv secrets during compilation.
vi.mock("@alchemy.run/infisical", async (original) => ({
  ...(await original<typeof import("@alchemy.run/infisical")>()),
  Secrets: () => Layer.empty,
}));
vi.mock("alchemy/Secrets", async (original) => ({
  ...(await original<typeof import("alchemy/Secrets")>()),
  DotEnv: () => Layer.empty,
}));

const offlineServices = Layer.mergeAll(
  AlchemyContextLive.pipe(Layer.provideMerge(PlatformServices)),
  Layer.succeed(AuthProviders, {}),
  Layer.succeed(SuppressMissingProviderConfig, true),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("executor-stack-compilation-must-not-call-cloud-api")),
  ),
);

it.effect("protects the production data, keys and EU backups with a private monitor", () =>
  Effect.gen(function* () {
    vi.stubEnv("EXECUTOR_BACKUP_ALERT_WEBHOOK_URL", "https://hooks.example.test/alert");
    try {
      for (const stage of ["prod", "dev"]) {
        const compiled = yield* executorStack.pipe(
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
        const byId = (id: string) => resources.find((r) => r.LogicalId === id);
        for (const id of [
          "AuthSecret",
          "EncryptionKey",
          "AuthSecretCopy",
          "EncryptionKeyCopy",
          "ExecutorData",
          "ExecutorBackups",
        ]) {
          assert.equal(byId(id)?.RemovalPolicy, stage === "prod" ? "protect" : "destroy", id);
        }
        assert.deepInclude(byId("ExecutorBackups")?.Props, {
          jurisdiction: "eu",
          locks:
            stage === "prod"
              ? [
                  {
                    id: "retain",
                    enabled: true,
                    condition: { type: "Age", maxAgeSeconds: 30 * 86400 },
                  },
                ]
              : [],
        });
        assert.deepInclude(byId("ExecutorBackupMonitor")?.Props, { workersDev: false });
        assert.deepInclude(byId("ExecutorFirewall")?.Props, {
          rules: [
            { direction: "in", protocol: "tcp", port: "22", sourceIps: ["0.0.0.0/0", "::/0"] },
          ],
        });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }),
);
