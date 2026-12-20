import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

// Standard Webhooks receivers reject timestamps more than five minutes off.
const MAX_AGE_SECONDS = 300;
const encoder = new TextEncoder();
const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

export class StandardWebhookSignError extends Schema.TaggedError<StandardWebhookSignError>()(
  "StandardWebhookSignError",
  { cause: Schema.Defect() },
) {}

export interface StandardWebhookMessage {
  /** `whsec_`-prefixed or bare base64 HMAC key. */
  readonly secret: string;
  readonly webhookId: string;
  readonly webhookTimestamp: string | number;
  readonly rawBody: string;
}

const tagOf = Effect.fnUntraced(function* (input: StandardWebhookMessage) {
  const keyBytes = yield* Effect.fromResult(Base64.decode(input.secret.replace(/^whsec_/, "")));
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, keyBytes);
  const tag = yield* mac.sign(
    key,
    encoder.encode(`${input.webhookId}.${input.webhookTimestamp}.${input.rawBody}`),
  );
  return Base64.encode(tag);
});

/** Signs a Standard Webhooks message: `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`. */
export const signStandardWebhook = Effect.fn("PlanaWebhook.sign")(
  function* (input: StandardWebhookMessage) {
    return `v1,${yield* tagOf(input)}`;
  },
  Effect.provide(layerMac),
  Effect.mapError((cause) => new StandardWebhookSignError({ cause })),
);

/** Checks the `webhook-*` headers against `secret`, rejecting timestamps over five minutes off. */
export const verifyStandardWebhook = Effect.fn("PlanaWebhook.verify")(
  function* (input: {
    readonly secret: string;
    readonly webhookId: string | undefined;
    readonly webhookTimestamp: string | undefined;
    readonly webhookSignature: string | undefined;
    readonly rawBody: string;
    readonly nowSeconds: number;
  }) {
    const { webhookId, webhookTimestamp, webhookSignature, nowSeconds } = input;
    if (!webhookId || !webhookTimestamp || !webhookSignature || !/^\d+$/.test(webhookTimestamp)) {
      return false;
    }
    const ts = Number(webhookTimestamp);
    if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > MAX_AGE_SECONDS) return false;
    const expected = encoder.encode(yield* tagOf({ ...input, webhookId, webhookTimestamp }));
    return webhookSignature
      .split(/\s+/)
      .some(
        (part) =>
          part.startsWith("v1,") && Mac.timingSafeEqual(encoder.encode(part.slice(3)), expected),
      );
  },
  Effect.provide(layerMac),
  Effect.orElseSucceed(() => false),
);
