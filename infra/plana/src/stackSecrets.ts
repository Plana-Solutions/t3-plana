import * as Infisical from "@alchemy.run/infisical";
import * as Secrets from "alchemy/Secrets";

export const INFISICAL_PROJECT_SLUG = "plana-policy-d-yib";

/** Stage secrets from Plana's Infisical EU project under `path`; `.env` overrides locally. */
export const planaStackSecrets = (path: string) => [
  Infisical.Secrets(({ stage }) => ({
    project: INFISICAL_PROJECT_SLUG,
    environment: stage === "prod" || stage === "staging" ? stage : "dev",
    path,
  })),
  Secrets.DotEnv(),
];
