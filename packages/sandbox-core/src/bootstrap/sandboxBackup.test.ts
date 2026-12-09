import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { signSandboxBackupToken, verifySandboxBackupToken } from "./sandboxBackup.ts";

describe("sandbox backup token", () => {
  const key = Redacted.make("backup-key");
  const environmentId = EnvironmentId.make("env-0123456789abcdef01234567");
  const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

  it.effect("names the account it was signed for", () =>
    Effect.gen(function* () {
      const token = yield* signSandboxBackupToken(key, environmentId);
      expect(yield* verifySandboxBackupToken(key, token)).toBe(environmentId);
      expect(yield* signSandboxBackupToken(key, environmentId)).toBe(token);
    }),
  );

  it.effect("rejects another account's id, another key, and malformed tokens", () =>
    Effect.gen(function* () {
      const token = yield* signSandboxBackupToken(key, environmentId);
      const mac = token.slice(token.lastIndexOf("."));
      expect(yield* verifySandboxBackupToken(key, `env-ffffffffffffffffffffffff${mac}`)).toBe(
        undefined,
      );
      expect(yield* verifySandboxBackupToken(Redacted.make("other-key"), token)).toBe(undefined);
      for (const malformed of ["", environmentId, `${environmentId}.zz`, mac]) {
        expect(yield* verifySandboxBackupToken(key, malformed)).toBe(undefined);
      }
    }),
  );

  it.effect("domain-separates the MAC and rejects invalid environment ids", () =>
    Effect.gen(function* () {
      const mac = yield* Mac.Mac;
      const encoder = new TextEncoder();
      const macKey = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(key)));

      // A raw HMAC without the `sandbox-backup-v1:` domain prefix must not verify.
      const unprefixed = yield* mac.sign(macKey, encoder.encode(environmentId));
      expect(
        yield* verifySandboxBackupToken(key, `${environmentId}.${Hex.encode(unprefixed)}`),
      ).toBe(undefined);

      // Even a validly signed payload that fails EnvironmentId decoding is rejected.
      const badId = "   ";
      const badIdSig = yield* mac.sign(macKey, encoder.encode(`sandbox-backup-v1:${badId}`));
      expect(yield* verifySandboxBackupToken(key, `${badId}.${Hex.encode(badIdSig)}`)).toBe(
        undefined,
      );
    }).pipe(Effect.provide(layerMac)),
  );
});
