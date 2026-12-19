import * as Infisical from "@alchemy.run/infisical";
import * as Secrets from "alchemy/Secrets";

import { INFISICAL_PROJECT_SLUG, infisicalEnvironment } from "./infisicalProject.ts";

/** Stage secrets from Plana's Infisical EU project under the selected paths; `.env` overrides locally. */
export const planaStackSecrets = (...paths: string[]) => [
  ...paths.map((path) =>
    Infisical.Secrets(({ stage }) => ({
      project: INFISICAL_PROJECT_SLUG,
      environment: infisicalEnvironment(stage),
      path,
    })),
  ),
  Secrets.DotEnv(),
];
