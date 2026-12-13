import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const PlanaSandboxBackups = Cloudflare.R2.Bucket("PlanaSandboxBackups", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

const CREDENTIALS_TTL_SECONDS = 3600;
const TOKEN_DOMAIN = "sandbox-backup-v1:";
const encoder = new TextEncoder();
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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

/** R2 temporary credentials signed locally with the parent key, limited to `prefix`. */
export const mintR2PrefixCredentials = Effect.fn("SandboxBackup.mintPrefixCredentials")(function* (
  parent: Cloudflare.R2.S3CredentialsValue,
  prefix: string,
  scope: "object-read-only" | "object-read-write",
  now: number,
): Effect.fn.Return<SandboxBackupCredentials> {
  const host = new URL(parent.endpoint).hostname;
  const iat = Math.floor(now / 1000);
  const exp = iat + CREDENTIALS_TTL_SECONDS;
  const claims = {
    bucket: parent.bucketName,
    scope,
    paths: { prefixPaths: [prefix], objectPaths: [] },
    sub: host.split(".")[0],
    iss: parent.accessKeyId,
    aud: host,
    iat,
    exp,
  };
  const unsigned = `${Base64Url.encode(encodeJson({ alg: "HS256", typ: "JWT" }))}.${Base64Url.encode(encodeJson(claims))}`;
  const jwt = `${unsigned}.${Base64Url.encode(yield* hmacSign(parent.secretAccessKey, unsigned))}`;
  const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", encoder.encode(jwt)));
  return {
    AccessKeyId: parent.accessKeyId,
    SecretAccessKey: Hex.encode(new Uint8Array(digest)),
    Token: Base64.encode(`jwt/${jwt}`),
    Expiration: DateTime.formatIso(DateTime.makeUnsafe(exp * 1000)),
    Bucket: parent.bucketName,
    Endpoint: parent.endpoint,
    Prefix: prefix,
  };
});
