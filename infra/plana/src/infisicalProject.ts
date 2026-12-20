// Dependency-free so other infra stacks (infra/executor, infra/relay) can import it.
export const INFISICAL_API_BASE_URL = "https://eu.infisical.com";
export const INFISICAL_PROJECT_SLUG = "plana-policy-d-yib";
export const INFISICAL_PROJECT_ID = "44700023-a45c-40a7-9f95-2ca69713cce2";

export const infisicalEnvironment = (stage: string) =>
  stage === "prod" || stage === "staging" ? stage : "dev";
