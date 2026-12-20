import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import { sandboxBackupCredentialsPath } from "@t3tools/contracts/sandbox";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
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
  return new URL(sandboxBackupCredentialsPath, policy.trim() || policyOrigin(stage)).href;
});

export const PlanaSandboxBackups = Cloudflare.R2.Bucket("PlanaSandboxBackups", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

const TOKEN_DOMAIN = "sandbox-backup-v1:";
const encoder = new TextEncoder();
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

const hmacKey = (key: string) => Mac.key(Mac.hmacSha256, encoder.encode(key));

export const hmacSign = Effect.fn("SandboxBackup.hmacSign")(
  function* (key: string, data: string) {
    return yield* (yield* Mac.Mac).sign(yield* hmacKey(key), encoder.encode(data));
  },
  Effect.provide(layerMac),
  Effect.orDie,
);

export const hmacVerify = Effect.fn("SandboxBackup.hmacVerify")(
  function* (key: string, signature: Uint8Array, data: string) {
    return yield* (yield* Mac.Mac).verify(yield* hmacKey(key), signature, encoder.encode(data));
  },
  Effect.provide(layerMac),
  Effect.orDie,
);

// Hashing first keeps the comparison constant-time across token lengths.
export const tokensEqual = Effect.fn("SandboxBackup.tokensEqual")(function* (
  left: string,
  right: string,
) {
  const digest = yield* Digest.Digest;
  const [a, b] = yield* Effect.all([
    digest.digest(Digest.sha256, encoder.encode(left)),
    digest.digest(Digest.sha256, encoder.encode(right)),
  ]);
  return Mac.timingSafeEqual(a, b);
}, Effect.provide(Digest.layerWebCrypto));

export const tokensEqualPromise = (left: string, right: string) =>
  Effect.runPromise(tokensEqual(left, right));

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
