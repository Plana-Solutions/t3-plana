// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
// An admin deploys this stack by hand, never from CI, because it defines what CI may assume.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Depot from "@alchemy.run/depot";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { INFISICAL_PROJECT_ID } from "./src/infisicalProject.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";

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
  Schema.fromJsonString(
    Schema.Struct({ token: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(32))) }),
  ),
);

export default Alchemy.Stack(
  "PlanaCi",
  {
    providers: Depot.providers().pipe(Layer.provideMerge(Infisical.providers())),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/"),
  },
  Effect.gen(function* () {
    // Depot's names are not per stage, so another stage would clash with the live values.
    if ((yield* Alchemy.Stack).stage !== "prod") {
      return yield* Effect.die("PlanaCi only deploys to the prod stage");
    }
    const variantName = "plana-solutions-t3-plana";
    const attributes = [{ key: "repository", value: "plana-solutions/t3-plana" }];
    const orgId = yield* Config.String("DEPOT_ORG_ID");
    const depotIdentity = (
      id: string,
      name: string,
      claims: { ref?: string; event_name: string; workflow: string },
    ) =>
      Infisical.ProjectIdentity(id, {
        project: INFISICAL_PROJECT_ID,
        name,
        roles: ["viewer"],
        oidcAuth: {
          oidcDiscoveryUrl: "https://identity.depot.dev",
          boundIssuer: "https://identity.depot.dev",
          boundAudiences: ["infisical"],
          boundClaims: {
            org_id: orgId,
            repository_owner: "Plana-Solutions",
            repository: "Plana-Solutions/t3-plana",
            ...claims,
          },
          accessTokenTTL: 900,
          accessTokenMaxTTL: 900,
        },
      });
    const identity = yield* depotIdentity("DeployIdentity", "depot-ci-deploy", {
      ref: "refs/heads/main",
      event_name: "workflow_run,workflow_dispatch",
      workflow: ".depot/workflows/deploy.yml,.depot/workflows/deploy-web.yml",
    });
    yield* Depot.CI.Variable("DeployIdentityId", {
      name: "INFISICAL_IDENTITY_ID",
      variantName,
      value: identity.id,
      attributes,
      description: "Infisical identity used by Depot CI to deploy t3-plana.",
    });
    // Same-repo PRs only (alchemy-plan.yml skips forks). `viewer` also reads prod; accepted for now.
    const planIdentity = yield* depotIdentity("PlanIdentity", "depot-ci-plan", {
      event_name: "pull_request,workflow_dispatch",
      workflow: ".depot/workflows/alchemy-plan.yml",
    });
    yield* Depot.CI.Variable("PlanIdentityId", {
      name: "INFISICAL_DEV_IDENTITY_ID",
      variantName,
      value: planIdentity.id,
      attributes,
      description:
        "Infisical identity used by Depot CI to dry-run t3-plana's Alchemy stacks on PRs.",
    });
    const fs = yield* FileSystem.FileSystem;
    const home = yield* Config.String("HOME");
    // Rotation steps are in docs/operations/06_plana-auth.md.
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
      });
    }
    return { identityId: identity.id, planIdentityId: planIdentity.id };
  }),
);
