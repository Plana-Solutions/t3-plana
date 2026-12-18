import { describe, expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import {
  scopePreviewPolicySigningKey,
  scopeSandboxBackupKeyForStage,
  signSandboxBackupToken,
  verifyBackupEnvironmentActive,
  verifySandboxBackupToken,
} from "./sandboxBackup.ts";

describe("sandbox backup token", () => {
  const key = Redacted.make("backup-key");
  const userId = "user_active";
  const environmentId = sandboxEnvironmentIdForUser(userId);
  const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

  it.effect("names the account it was signed for", () =>
    Effect.gen(function* () {
      const token = yield* signSandboxBackupToken(key, { userId });
      expect(yield* verifySandboxBackupToken(key, token)).toEqual({ environmentId, userId });
      expect(yield* signSandboxBackupToken(key, { userId })).toBe(token);
    }),
  );

  it.effect("rejects another account's id, another key, and malformed tokens", () =>
    Effect.gen(function* () {
      const token = yield* signSandboxBackupToken(key, { userId });
      const mac = token.slice(token.lastIndexOf("."));
      expect(yield* verifySandboxBackupToken(key, `v2.dXNlcl9vdGhlcg${mac}`)).toBe(undefined);
      expect(yield* verifySandboxBackupToken(Redacted.make("other-key"), token)).toBe(undefined);
      for (const malformed of ["", environmentId, `${environmentId}.zz`, mac]) {
        expect(yield* verifySandboxBackupToken(key, malformed)).toBe(undefined);
      }
    }),
  );

  it.effect("accepts both legacy environment-only token formats", () =>
    Effect.gen(function* () {
      const mac = yield* Mac.Mac;
      const encoder = new TextEncoder();
      const macKey = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(key)));

      const prefixed = yield* mac.sign(
        macKey,
        encoder.encode(`sandbox-backup-v1:${environmentId}`),
      );
      const signed = `${environmentId}.${Hex.encode(prefixed)}`;
      expect(yield* verifySandboxBackupToken(key, signed)).toEqual({ environmentId });

      // Legacy tokens persisted on sandboxes provisioned before domain separation must still verify.
      const legacySig = yield* mac.sign(macKey, encoder.encode(environmentId));
      const legacyToken = `${environmentId}.${Hex.encode(legacySig)}`;
      expect(legacyToken).not.toBe(signed);
      expect(yield* verifySandboxBackupToken(key, legacyToken)).toEqual({ environmentId });

      // Forged, wrong-key, wrong-domain, and malformed legacy tokens must still fail.
      expect(yield* verifySandboxBackupToken(Redacted.make("other-key"), legacyToken)).toBe(
        undefined,
      );
      expect(
        yield* verifySandboxBackupToken(
          key,
          `env-ffffffffffffffffffffffff.${Hex.encode(legacySig)}`,
        ),
      ).toBe(undefined);
      const otherDomainSig = yield* mac.sign(macKey, encoder.encode(`other-v1:${environmentId}`));
      expect(
        yield* verifySandboxBackupToken(key, `${environmentId}.${Hex.encode(otherDomainSig)}`),
      ).toBe(undefined);

      // Even a validly signed payload that fails EnvironmentId decoding is rejected.
      const badId = "   ";
      const badIdSig = yield* mac.sign(macKey, encoder.encode(`sandbox-backup-v1:${badId}`));
      expect(yield* verifySandboxBackupToken(key, `${badId}.${Hex.encode(badIdSig)}`)).toBe(
        undefined,
      );
      const badIdLegacySig = yield* mac.sign(macKey, encoder.encode(badId));
      expect(yield* verifySandboxBackupToken(key, `${badId}.${Hex.encode(badIdLegacySig)}`)).toBe(
        undefined,
      );
    }).pipe(Effect.provide(layerMac)),
  );

  it.effect("derives distinct per-stage backup signing keys for pr-<n> previews", () =>
    Effect.gen(function* () {
      const pr66Key = yield* scopeSandboxBackupKeyForStage("pr-66", key);
      const pr99Key = yield* scopeSandboxBackupKeyForStage("pr-99", key);
      const devKey = yield* scopeSandboxBackupKeyForStage("dev", key);

      expect(Redacted.value(devKey)).toBe(Redacted.value(key));
      expect(Redacted.value(pr66Key)).not.toBe(Redacted.value(key));
      expect(Redacted.value(pr66Key)).not.toBe(Redacted.value(pr99Key));

      const pr66Token = yield* signSandboxBackupToken(pr66Key, { userId });
      expect(yield* verifySandboxBackupToken(pr66Key, pr66Token)).toEqual({
        environmentId,
        userId,
      });
      expect(yield* verifySandboxBackupToken(pr99Key, pr66Token)).toBe(undefined);
      expect(yield* verifySandboxBackupToken(devKey, pr66Token)).toBe(undefined);

      const pr66Policy = yield* scopePreviewPolicySigningKey("pr-66", key);
      const pr99Policy = yield* scopePreviewPolicySigningKey("pr-99", key);
      const devPolicy = yield* scopePreviewPolicySigningKey("dev", key);
      expect(Redacted.value(devPolicy)).toBe(Redacted.value(key));
      expect(Redacted.value(pr66Policy)).not.toBe(Redacted.value(key));
      expect(Redacted.value(pr66Policy)).not.toBe(Redacted.value(pr99Policy));
      expect(Redacted.value(pr66Policy)).not.toBe(Redacted.value(pr66Key));
    }),
  );

  it.effect(
    "verifyBackupEnvironmentActive grants active members, revokes removed/deleted accounts, and fails closed on DB error",
    () =>
      Effect.gen(function* () {
        let rows: Array<{ readonly userId: string }> = [
          { userId: "user_active" },
          { userId: "user_other" },
        ];
        let failQuery = false;
        let pagesRead = 0;
        const db = {
          prepare: () => ({
            bind: (id: unknown) => ({
              first: () =>
                failQuery
                  ? Effect.die("d1 down")
                  : Effect.succeed(rows.find((row) => row.userId === id) ?? null),
              all: () => {
                pagesRead++;
                return failQuery
                  ? Effect.die("d1 down")
                  : Effect.succeed({ results: rows, success: true, meta: {} });
              },
            }),
          }),
        } as unknown as Parameters<typeof verifyBackupEnvironmentActive>[0];

        const owner = { environmentId, userId };
        const removedEnv = sandboxEnvironmentIdForUser("user_removed");

        expect(yield* verifyBackupEnvironmentActive(db, owner)).toBe("active");
        expect(pagesRead).toBe(0);
        expect(yield* verifyBackupEnvironmentActive(db, { environmentId })).toBe("active");
        expect(yield* verifyBackupEnvironmentActive(db, { environmentId: removedEnv })).toBe(
          "revoked",
        );

        rows = [{ userId: "user_other" }];
        expect(yield* verifyBackupEnvironmentActive(db, owner)).toBe("revoked");

        expect(yield* verifyBackupEnvironmentActive(db, { environmentId })).toBe("revoked");
        failQuery = true;
        expect(yield* verifyBackupEnvironmentActive(db, owner)).toBe("unavailable");
        expect(yield* verifyBackupEnvironmentActive(db, { environmentId })).toBe("unavailable");
      }).pipe(
        Effect.provideService(Alchemy.RuntimeContext, {
          Type: "test",
          id: "test",
          env: {},
          get: () => Effect.undefined,
          set: (key) => Effect.succeed(key),
        }),
      ),
  );
});
