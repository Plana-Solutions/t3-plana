// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
// An admin deploys this stack by hand, never from CI, because it defines what CI may assume.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Depot from "@alchemy.run/depot";
import * as Infisical from "@alchemy.run/infisical";
import { getProjectBySlug } from "@distilled.cloud/infisical";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { INFISICAL_PROJECT_SLUG, planaStackSecrets } from "./src/stackSecrets.ts";

const taskCacheLogins = [
  {
    id: "TaskCacheReadToken",
    name: "T3_TASK_CACHE_READ_TOKEN",
    file: "ci-reader.json",
    description: "Read-only ci-reader login for the Plana task cache (infra/task-cache)",
  },
  {
    id: "TaskCacheWriteToken",
    name: "T3_TASK_CACHE_WRITE_TOKEN",
    file: "ci-depot.json",
    description: "ci-depot writer login for the Plana task cache (infra/task-cache)",
  },
];

const decodeCredential = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ token: Schema.RedactedFromValue(Schema.NonEmptyString) })),
);

export default Alchemy.Stack(
  "PlanaCi",
  {
    providers: Depot.providers().pipe(
      Layer.provideMerge(Infisical.providers()),
      Layer.provideMerge(Cloudflare.providers()),
    ),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/"),
  },
  Effect.gen(function* () {
    const variantName = "plana-solutions-t3-plana";
    const attributes = [{ key: "repository", value: "plana-solutions/t3-plana" }];
    const project = yield* getProjectBySlug({ slug: INFISICAL_PROJECT_SLUG }).pipe(
      Effect.provide(Infisical.providers()),
      Effect.orDie,
    );
    const identity = yield* Infisical.ProjectIdentity("DeployIdentity", {
      project: project.id,
      name: "depot-ci-deploy",
      roles: ["viewer"],
      oidcAuth: {
        oidcDiscoveryUrl: "https://identity.depot.dev",
        boundIssuer: "https://identity.depot.dev",
        boundAudiences: ["infisical"],
        boundClaims: { repository_owner: "Plana-Solutions" },
        accessTokenTTL: 900,
        accessTokenMaxTTL: 900,
      },
    });
    yield* Depot.CI.Variable("DeployIdentityId", {
      name: "INFISICAL_IDENTITY_ID",
      variantName,
      value: identity.id,
      attributes,
      description: "Infisical identity used by Depot CI to deploy t3-plana.",
    });
    const fs = yield* FileSystem.FileSystem;
    const home = yield* Config.String("HOME");
    // Rotate with `node infra/task-cache/scripts/manage.ts add-writer ci-depot` (or replace the reader),
    // then deploy infra/task-cache followed by this stack.
    for (const login of taskCacheLogins) {
      const credential = yield* decodeCredential(
        yield* fs.readFileString(`${home}/.config/t3-task-cache/${login.file}`).pipe(Effect.orDie),
      ).pipe(
        Effect.catch(() => Effect.die(new Error(`Invalid task-cache credential: ${login.file}`))),
      );
      yield* Depot.CI.Secret(login.id, {
        name: login.name,
        variantName,
        attributes,
        description: login.description,
        value: credential.token,
      }).pipe(adopt(true));
    }
    return { identityId: identity.id };
  }),
);
