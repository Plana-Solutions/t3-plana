import * as infisical from "@distilled.cloud/infisical";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { INFISICAL_API_BASE_URL, INFISICAL_PROJECT_ID } from "./infisicalProject.ts";

export interface SecretRef {
  readonly environment: string;
  readonly path: string;
  readonly name: string;
}

const params = (ref: SecretRef) => ({
  projectId: INFISICAL_PROJECT_ID,
  environment: ref.environment,
  secretPath: ref.path,
  secretName: ref.name,
  type: "shared" as const,
});

const withToken =
  (token: Redacted.Redacted<string>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      infisical.Retry.none,
      Effect.provide(infisical.fromApiKey({ apiKey: token, apiBaseUrl: INFISICAL_API_BASE_URL })),
    );

/** Plaintext value; `null` when the secret does not exist, `undefined` when Infisical hides it. */
export const readSecret = (token: Redacted.Redacted<string>, ref: SecretRef) =>
  infisical
    .getSecretByNameV4({
      ...params(ref),
      viewSecretValue: true,
      expandSecretReferences: false,
      includeImports: false,
    })
    .pipe(
      Effect.map(({ secret }) => {
        if (secret.secretValueHidden) return undefined;
        const value = secret.secretValue;
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      }),
      Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      withToken(token),
    );

/** `false` when a secret-approval policy parked the write instead of applying it. */
export const createSecret = (token: Redacted.Redacted<string>, ref: SecretRef, value: string) =>
  infisical
    .createSecretV4({
      ...params(ref),
      secretValue: Redacted.make(value),
      skipMultilineEncoding: true,
    })
    .pipe(
      Effect.map((result) => !("approval" in result)),
      withToken(token),
    );
