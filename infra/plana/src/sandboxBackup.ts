import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const POLICY_PROD_DOMAIN = "policy.planasolutions.ai";

/** Default public origin of the stage's PolicyApi Worker; `.depot/workflows/deploy.yml` asserts it. */
export const policyOrigin = (stage: string) =>
  stage === "prod"
    ? "https://" + POLICY_PROD_DOMAIN
    : `https://plana-policy-api-${stage}.planasolutions.workers.dev`;

// Both stacks must pin the same Worker origin without a circular Worker.ref.
export const sandboxBackupCredentialsUrl = Effect.fn("SandboxBackup.credentialsUrl")(function* (
  stage: string,
) {
  const configured = yield* Config.String("PLANA_BACKUP_CREDENTIALS_URL").pipe(
    Config.withDefault(""),
  );
  if (configured.trim()) return configured.trim();
  const policy = yield* Config.String("PLANA_POLICY_URL").pipe(Config.withDefault(""));
  return new URL("/v1/sandbox-backup-credentials", policy.trim() || policyOrigin(stage)).href;
});

export const PlanaSandboxBackups = Cloudflare.R2.Bucket("PlanaSandboxBackups", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

const TOKEN_DOMAIN = "sandbox-backup-v1:";
const encoder = new TextEncoder();
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

const importHmacKey = (secret: string | Uint8Array, usage: KeyUsage) =>
  Effect.promise(() =>
    crypto.subtle.importKey(
      "raw",
      typeof secret === "string" ? encoder.encode(secret) : new Uint8Array(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      [usage],
    ),
  );

export const hmacSign = (key: string | Uint8Array, data: string) =>
  importHmacKey(key, "sign").pipe(
    Effect.flatMap((k) =>
      Effect.promise(() => crypto.subtle.sign("HMAC", k, encoder.encode(data))),
    ),
    Effect.map((buf) => new Uint8Array(buf)),
  );

export const hmacVerify = (key: string | Uint8Array, signature: Uint8Array, data: string) =>
  importHmacKey(key, "verify").pipe(
    Effect.flatMap((k) =>
      Effect.promise(() =>
        crypto.subtle.verify("HMAC", k, new Uint8Array(signature), encoder.encode(data)),
      ),
    ),
  );

export const tokensEqualPromise = async (left: string, right: string): Promise<boolean> => {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
};

export const tokensEqual = (left: string, right: string) =>
  Effect.promise(() => tokensEqualPromise(left, right));

export const signSandboxBackupToken = Effect.fn("SandboxBackup.signToken")(function* (
  key: Redacted.Redacted<string>,
  environmentId: EnvironmentId,
) {
  return `${environmentId}.${Hex.encode(yield* hmacSign(Redacted.value(key), `${TOKEN_DOMAIN}${environmentId}`))}`;
});

export const verifySandboxBackupToken = Effect.fn("SandboxBackup.verifyToken")(function* (
  key: Redacted.Redacted<string>,
  token: string,
) {
  const dot = token.lastIndexOf(".");
  const tag = Hex.decode(token.slice(dot + 1));
  if (dot <= 0 || Result.isFailure(tag)) return undefined;
  const envId = decodeEnvironmentId(token.slice(0, dot));
  if (Option.isNone(envId)) return undefined;
  const secret = Redacted.value(key);
  // Accept legacy tokens signed over bare environmentId for already-provisioned sandboxes.
  const valid =
    (yield* hmacVerify(secret, tag.success, `${TOKEN_DOMAIN}${envId.value}`)) ||
    (yield* hmacVerify(secret, tag.success, envId.value));
  return valid ? envId.value : undefined;
});
