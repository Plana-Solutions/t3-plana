import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export class SecretCryptoError extends Schema.TaggedError<SecretCryptoError>()(
  "SecretCryptoError",
  {
    operation: Schema.Literals(["derive-key", "encrypt", "decrypt", "hash"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "derive-key":
        return "Failed to derive AES-GCM encryption key.";
      case "encrypt":
        return "Failed to encrypt secret payload.";
      case "decrypt":
        return "Failed to decrypt secret payload.";
      case "hash":
        return "Failed to compute policy ETag.";
    }
  }
}

export class PolicyKek extends Context.Service<
  PolicyKek,
  { readonly kek: Redacted.Redacted<string>; readonly keyVersion: number }
>()("t3code-plana-policy/crypto/PolicyKek") {}

export interface EncryptedSecretPayload {
  readonly ciphertext: string;
  readonly iv: string;
}

export class PlanaCrypto extends Context.Service<
  PlanaCrypto,
  {
    readonly keyVersion: number;
    readonly encryptSecret: (input: {
      readonly plaintext: Redacted.Redacted<string>;
      readonly aad: string;
    }) => Effect.Effect<EncryptedSecretPayload, SecretCryptoError>;
    readonly decryptSecret: (input: {
      readonly ciphertext: string;
      readonly iv: string;
      readonly aad: string;
    }) => Effect.Effect<Redacted.Redacted<string>, SecretCryptoError>;
    readonly computePolicyEtag: (payloadJson: string) => Effect.Effect<string>;
    readonly timingSafeEqual: (left: string, right: string) => Effect.Effect<boolean>;
  }
>()("t3code-plana-policy/crypto/PlanaCrypto") {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const make = Effect.gen(function* () {
  const { kek, keyVersion } = yield* PolicyKek;
  const aead = yield* Aead.Aead;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const kekBytes = yield* digest.digest(Digest.sha256, encoder.encode(Redacted.value(kek)));
  const aesKey = yield* Aead.key(Aead.aes256Gcm, kekBytes).pipe(
    Effect.mapError((cause) => new SecretCryptoError({ operation: "derive-key", cause })),
  );

  const encryptSecret = Effect.fn("PlanaCrypto.encryptSecret")(
    function* (input: { readonly plaintext: Redacted.Redacted<string>; readonly aad: string }) {
      const iv = yield* random.randomBytes(12);
      const sealed = yield* aead.encrypt(aesKey, encoder.encode(Redacted.value(input.plaintext)), {
        nonce: iv,
        aad: encoder.encode(input.aad),
      });
      return {
        ciphertext: Base64.encode(sealed),
        iv: Base64.encode(iv),
      } satisfies EncryptedSecretPayload;
    },
    Effect.mapError((cause) => new SecretCryptoError({ operation: "encrypt", cause })),
  );

  const decryptSecret = Effect.fn("PlanaCrypto.decryptSecret")(
    function* (input: { readonly ciphertext: string; readonly iv: string; readonly aad: string }) {
      const ivBytes = yield* Effect.fromResult(Base64.decode(input.iv));
      const cipherBytes = yield* Effect.fromResult(Base64.decode(input.ciphertext));
      const decrypted = yield* aead.decrypt(aesKey, cipherBytes, {
        nonce: ivBytes,
        aad: encoder.encode(input.aad),
      });
      return Redacted.make(decoder.decode(decrypted));
    },
    Effect.mapError((cause) => new SecretCryptoError({ operation: "decrypt", cause })),
  );

  const computePolicyEtag = Effect.fn("PlanaCrypto.computePolicyEtag")(function* (
    payloadJson: string,
  ) {
    const hash = yield* digest.digest(Digest.sha256, encoder.encode(payloadJson));
    return `"${Hex.encode(hash).slice(0, 24)}"`;
  });

  /** Constant-time string equality via SHA-256 digests so neither length nor prefix leaks. */
  const timingSafeEqual = Effect.fn("PlanaCrypto.timingSafeEqual")(function* (
    left: string,
    right: string,
  ) {
    const [leftHash, rightHash] = yield* Effect.all(
      [
        digest.digest(Digest.sha256, encoder.encode(left)),
        digest.digest(Digest.sha256, encoder.encode(right)),
      ],
      { concurrency: 2 },
    );
    return Mac.timingSafeEqual(leftHash, rightHash);
  });

  return PlanaCrypto.of({
    keyVersion,
    encryptSecret,
    decryptSecret,
    computePolicyEtag,
    timingSafeEqual,
  });
});

const layer = Layer.effect(PlanaCrypto, make);

export const layerWebCrypto = layer.pipe(
  Layer.provide(
    Layer.mergeAll(Aead.layerWebCrypto, Digest.layerWebCrypto).pipe(
      Layer.provideMerge(SecureRandom.layerWebCrypto),
    ),
  ),
);
