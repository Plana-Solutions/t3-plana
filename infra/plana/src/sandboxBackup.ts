import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * Every account's sandbox backups, each under its own `<environmentId>/` prefix. Retained across
 * stack teardowns so account workspaces are not lost on redeploys.
 */
export const PlanaSandboxBackups = Cloudflare.R2.Bucket("PlanaSandboxBackups", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

const TOKEN_DOMAIN = "sandbox-backup-v1:";
const encoder = new TextEncoder();
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

const importHmacKey = (secret: string, usages: ReadonlyArray<KeyUsage>) =>
  Effect.promise(() =>
    crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      [...usages],
    ),
  );

export const hmacSign = (key: string, data: string) =>
  importHmacKey(key, ["sign"]).pipe(
    Effect.flatMap((cryptoKey) =>
      Effect.promise(() => crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data))),
    ),
    Effect.map((buf) => new Uint8Array(buf)),
  );

export const hmacVerify = (key: string, signature: Uint8Array, data: string) =>
  importHmacKey(key, ["verify"]).pipe(
    Effect.flatMap((cryptoKey) =>
      Effect.promise(() =>
        crypto.subtle.verify("HMAC", cryptoKey, new Uint8Array(signature), encoder.encode(data)),
      ),
    ),
  );

/**
 * Names the one account whose backups a sandbox may reach: `<environmentId>.<HMAC>`. Derived
 * deterministically so a sandbox's env stays identical across concurrent creates.
 */
export const signSandboxBackupToken = Effect.fn("SandboxBackup.signToken")(function* (
  key: Redacted.Redacted<string>,
  environmentId: EnvironmentId,
) {
  const signature = yield* hmacSign(Redacted.value(key), `${TOKEN_DOMAIN}${environmentId}`);
  return `${environmentId}.${Hex.encode(signature)}`;
});

/** The environment id a token was signed for, or undefined when the signature doesn't match. */
export const verifySandboxBackupToken = Effect.fn("SandboxBackup.verifyToken")(function* (
  key: Redacted.Redacted<string>,
  token: string,
) {
  const dot = token.lastIndexOf(".");
  const tag = Hex.decode(token.slice(dot + 1));
  if (dot <= 0 || Result.isFailure(tag)) return undefined;
  const environmentId = decodeEnvironmentId(token.slice(0, dot));
  if (Option.isNone(environmentId)) return undefined;
  const secret = Redacted.value(key);
  const valid = yield* hmacVerify(secret, tag.success, `${TOKEN_DOMAIN}${environmentId.value}`);
  // Accept legacy tokens signed over bare environmentId for already-provisioned sandboxes.
  const validLegacy = valid ? false : yield* hmacVerify(secret, tag.success, environmentId.value);
  return valid || validLegacy ? environmentId.value : undefined;
});
