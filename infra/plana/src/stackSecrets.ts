import * as Infisical from "@alchemy.run/infisical";
import * as Secrets from "alchemy/Secrets";

/** Stage secrets from Plana's Infisical EU project under `path`; `.env` overrides locally. */
export const planaStackSecrets =
  (path: string) =>
  ({ stage }: Secrets.SecretsContext) => {
    const folder = (path: string) =>
      Infisical.Secrets({
        project: "44700023-a45c-40a7-9f95-2ca69713cce2",
        environment: stage === "prod" || stage === "staging" ? stage : "dev",
        path,
      });
    return [
      folder(path),
      ...(path === "/" && stage === "dev" ? [folder("/resend")] : []),
      Secrets.DotEnv(),
    ];
  };
