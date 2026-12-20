// Dependency-free so other infra stacks (infra/relay) can import it.
export const DASHBOARD_ZONE = "planasolutions.ai";
export const POLICY_PROD_DOMAIN = `policy.${DASHBOARD_ZONE}`;

/** Default public origin of the stage's PolicyApi Worker; `.depot/workflows/deploy.yml` asserts it. */
export const policyOrigin = (stage: string) =>
  stage === "prod"
    ? "https://" + POLICY_PROD_DOMAIN
    : `https://plana-policy-api-${stage}.plana-marketing-site.workers.dev`;

/** Default audience of Plana tokens; the policy Worker signs for it and the relay checks it. */
export const relayAudience = (stage: string) =>
  `https://relay-${stage === "staging" ? "staging" : "dev"}.planasolutions.ai`;

/** Host of the stage's dashboard web Worker (web.run.ts), which also serves Plana sign-in. */
export const dashboardHost = (stage: string) =>
  stage === "prod" ? `dashboard.${DASHBOARD_ZONE}` : `dashboard-${stage}.${DASHBOARD_ZONE}`;
