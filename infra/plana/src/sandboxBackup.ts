import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  isDurableStage,
  isEphemeralPreviewStage,
  POLICY_PROD_DOMAIN,
  policyStageOrigin,
} from "./stagePolicy.ts";

export { POLICY_PROD_DOMAIN };

// Both stacks must pin the same Worker origin without a circular Worker.ref.
export const sandboxBackupCredentialsUrl = Effect.fn("SandboxBackup.credentialsUrl")(function* (
  stage: string,
) {
  if (isEphemeralPreviewStage(stage)) {
    return new URL("/v1/sandbox-backup-credentials", policyStageOrigin(stage)).href;
  }
  const configured = yield* Config.String("PLANA_BACKUP_CREDENTIALS_URL").pipe(
    Config.withDefault(""),
  );
  if (configured.trim()) return configured.trim();
  const policy = yield* Config.String("PLANA_POLICY_URL").pipe(Config.withDefault(""));
  const origin = policy.trim() || policyStageOrigin(stage);
  return new URL("/v1/sandbox-backup-credentials", origin).href;
});

export const PlanaSandboxBackups = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  return yield* Cloudflare.R2.Bucket("PlanaSandboxBackups", {
    jurisdiction: "eu",
    ...(isEphemeralPreviewStage(stage) ? { forceDestroy: true } : {}),
  }).pipe(RemovalPolicy.retain(isDurableStage(stage)));
});

const TOKEN_DOMAIN = "sandbox-backup-v2:";
const STAGE_KEY_DOMAIN = "plana-preview-stage-key-v1:";
const POLICY_STAGE_KEY_DOMAIN = "plana-preview-policy-signing-key-v1:";
const encoder = new TextEncoder();
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

/**
 * Derives an isolated per-stage sandbox backup signing key for ephemeral previews so tokens
 * issued for one PR preview can never verify on another PR or durable stage.
 */
export const scopeSandboxBackupKeyForStage = Effect.fn("SandboxBackup.scopeKeyForStage")(function* (
  stage: string,
  key: Redacted.Redacted<string>,
) {
  if (!isEphemeralPreviewStage(stage)) return key;
  const derived = yield* hmacSign(Redacted.value(key), `${STAGE_KEY_DOMAIN}${stage}`);
  return Redacted.make(Hex.encode(derived));
});

/**
 * Derives an isolated per-stage Policy bearer signing key for ephemeral previews so `PlanaPolicy`
 * and `T3CodeRelay` share a stage-specific secret without ever binding the master preview key.
 */
export const scopePreviewPolicySigningKey = Effect.fn("SandboxBackup.scopePolicyKeyForStage")(
  function* (stage: string, key: Redacted.Redacted<string>) {
    if (!isEphemeralPreviewStage(stage)) return key;
    const derived = yield* hmacSign(Redacted.value(key), `${POLICY_STAGE_KEY_DOMAIN}${stage}`);
    return Redacted.make(Hex.encode(derived));
  },
);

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

export interface BackupIdentity {
  readonly environmentId: EnvironmentId;
  readonly userId?: string;
}

export const signSandboxBackupTokenV1 = Effect.fn("SandboxBackup.signTokenV1")(function* (
  key: Redacted.Redacted<string>,
  environmentId: EnvironmentId,
) {
  return `${environmentId}.${Hex.encode(yield* hmacSign(Redacted.value(key), `sandbox-backup-v1:${environmentId}`))}`;
});

export const signSandboxBackupToken = Effect.fn("SandboxBackup.signToken")(function* (
  key: Redacted.Redacted<string>,
  owner: { readonly userId: string },
) {
  const body = Base64Url.encode(owner.userId);
  return `v2.${body}.${Hex.encode(yield* hmacSign(Redacted.value(key), `${TOKEN_DOMAIN}${body}`))}`;
});

export const verifySandboxBackupToken = Effect.fn("SandboxBackup.verifyToken")(function* (
  key: Redacted.Redacted<string>,
  token: string,
): Effect.fn.Return<BackupIdentity | undefined> {
  const dot = token.lastIndexOf(".");
  const tag = Hex.decode(token.slice(dot + 1));
  if (dot <= 0 || Result.isFailure(tag)) return undefined;
  const secret = Redacted.value(key);
  if (token.startsWith("v2.")) {
    const body = token.slice(3, dot);
    if (!(yield* hmacVerify(secret, tag.success, `${TOKEN_DOMAIN}${body}`))) return undefined;
    const user = Base64Url.decodeString(body);
    if (Result.isFailure(user) || !user.success.trim()) return undefined;
    return { userId: user.success, environmentId: sandboxEnvironmentIdForUser(user.success) };
  }

  // Existing sandboxes have either a v1 or a bare environment ID signature.
  const envId = decodeEnvironmentId(token.slice(0, dot));
  if (Option.isNone(envId)) return undefined;
  const valid =
    (yield* hmacVerify(secret, tag.success, `sandbox-backup-v1:${envId.value}`)) ||
    (yield* hmacVerify(secret, tag.success, envId.value));
  return valid ? { environmentId: envId.value } : undefined;
});

export type BackupEnvironmentStatus = "active" | "revoked" | "unavailable";

const BACKUP_MEMBER_PAGE_SIZE = 1_000;

export const verifyBackupEnvironmentActive = Effect.fn("SandboxBackup.verifyEnvironmentActive")(
  function* (
    db: Pick<Cloudflare.D1.QueryDatabaseClient, "prepare">,
    { environmentId, userId }: BackupIdentity,
  ) {
    if (userId !== undefined) {
      const row = yield* db
        .prepare(
          "SELECT 1 FROM member m INNER JOIN user u ON u.id = m.userId WHERE m.userId = ? LIMIT 1",
        )
        .bind(userId)
        .first();
      return row ? ("active" as const) : ("revoked" as const);
    }

    // Only legacy tokens lack the owner needed for the indexed membership lookup.
    let lastUserId: string | undefined;
    for (;;) {
      const statement =
        lastUserId === undefined
          ? db.prepare(
              "SELECT DISTINCT m.userId AS userId FROM member m INNER JOIN user u ON u.id = m.userId ORDER BY m.userId ASC LIMIT ?",
            )
          : db.prepare(
              "SELECT DISTINCT m.userId AS userId FROM member m INNER JOIN user u ON u.id = m.userId WHERE m.userId > ? ORDER BY m.userId ASC LIMIT ?",
            );
      const page = yield* (
        lastUserId === undefined
          ? statement.bind(BACKUP_MEMBER_PAGE_SIZE)
          : statement.bind(lastUserId, BACKUP_MEMBER_PAGE_SIZE)
      ).all<{ readonly userId: string }>();
      const rows = page.results ?? [];
      for (const row of rows) {
        if (sandboxEnvironmentIdForUser(row.userId) === environmentId) {
          return "active" as const;
        }
      }
      if (rows.length < BACKUP_MEMBER_PAGE_SIZE) {
        return "revoked" as const;
      }
      lastUserId = rows.at(-1)!.userId;
    }
  },
  Effect.catchCause(() => Effect.succeed<BackupEnvironmentStatus>("unavailable")),
);
