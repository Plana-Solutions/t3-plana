// Dependency-free so other infra stacks (infra/relay) can import it.
export const POLICY_PROD_DOMAIN = "policy.planasolutions.ai";

/** Default public origin of the stage's PolicyApi Worker; `.depot/workflows/deploy.yml` asserts it. */
export const policyOrigin = (stage: string) =>
  stage === "prod"
    ? "https://" + POLICY_PROD_DOMAIN
    : `https://plana-policy-api-${stage}.planasolutions.workers.dev`;
