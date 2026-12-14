import * as Infisical from "@alchemy.run/infisical";
import * as Secrets from "alchemy/Secrets";

/** Stage secrets from Plana's Infisical EU project under the selected paths; `.env` overrides locally. */
export const planaStackSecrets = (...paths: string[]) => [
  ...paths.map((path) =>
    Infisical.Secrets(({ stage }) => ({
      project: "plana-policy-d-yib",
      environment: stage === "prod" || stage === "staging" ? stage : "dev",
      path,
    })),
  ),
  Secrets.DotEnv(),
];
