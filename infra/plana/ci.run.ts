// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
// An admin deploys this stack by hand, never from CI, because it defines what CI may assume.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Depot from "@alchemy.run/depot";
import * as Infisical from "@alchemy.run/infisical";
import { getProjectBySlug } from "@distilled.cloud/infisical";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { INFISICAL_PROJECT_SLUG, planaStackSecrets } from "./src/stackSecrets.ts";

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
      variantName: "plana-solutions-t3-plana",
      value: identity.id,
      attributes: [{ key: "repository", value: "plana-solutions/t3-plana" }],
      description: "Infisical identity used by Depot CI to deploy t3-plana.",
    });
    return { identityId: identity.id };
  }),
);
