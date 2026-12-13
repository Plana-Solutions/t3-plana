import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export const AccountEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("sandbox.wake"),
    data: Schema.Struct({ id: Schema.NonEmptyString }),
  }),
  Schema.Struct({
    type: Schema.Literal("user.created"),
    data: Schema.Struct({ id: Schema.String, orgId: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal("user.deleted"),
    data: Schema.Struct({ id: Schema.String, email: Schema.String }),
  }),
]);
export type AccountEvent = typeof AccountEvent.Type;

const encodeAccountEvent = Schema.encodeEffect(Schema.fromJsonString(AccountEvent));

export class AccountEventNotDelivered extends Schema.TaggedError<AccountEventNotDelivered>()(
  "AccountEventNotDelivered",
  { type: Schema.String, cause: Schema.Defect() },
) {}

/** Fails when the relay did not accept the event; callers decide whether that blocks them. */
export type SendAccountEvent = (
  event: AccountEvent,
) => Effect.Effect<void, AccountEventNotDelivered>;

export const ACCOUNT_WEBHOOK_PATH = "/v1/webhooks/plana";

const encoder = new TextEncoder();

/** Standard Webhooks `v1` signature over `<id>.<timestamp>.<body>`. */
export const signAccountWebhook = Effect.fn("AccountWebhook.sign")(function* (input: {
  readonly secret: Redacted.Redacted<string>;
  readonly id: string;
  readonly timestamp: number;
  readonly body: string;
}) {
  const keyBytes = Buffer.from(Redacted.value(input.secret).replace(/^whsec_/, ""), "base64");
  const tag = yield* Effect.promise(async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`${input.id}.${input.timestamp}.${input.body}`),
    );
  });
  return `v1,${Buffer.from(tag).toString("base64")}`;
});

const senderLayer = Layer.mergeAll(FetchHttpClient.layer, SecureRandom.layerWebCrypto);

/** Posts account events to the relay, which queues new members' sandboxes and cleans up deleted users. */
export const makeAccountWebhookSender = (config: {
  readonly relayUrl: string | undefined;
  readonly secret: Redacted.Redacted<string> | undefined;
}): SendAccountEvent => {
  const { relayUrl, secret } = config;
  if (relayUrl === undefined || secret === undefined) {
    return Effect.fn("AccountWebhook.skip")(function* (event) {
      yield* Effect.logInfo(
        "Account webhook is off: set PLANA_RELAY_URL and PLANA_ACCOUNT_WEBHOOK_SECRET",
        { type: event.type },
      );
    });
  }
  const url = new URL(ACCOUNT_WEBHOOK_PATH, relayUrl).href;
  return Effect.fn("AccountWebhook.send")(
    function* (event) {
      const id = yield* (yield* SecureRandom.SecureRandom).uuidV4();
      const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      const body = yield* encodeAccountEvent(event);
      const signature = yield* signAccountWebhook({ secret, id, timestamp, body });
      const wake = event.type === "sandbox.wake";
      yield* HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeaders({
          "webhook-id": id,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signature,
        }),
        HttpClientRequest.bodyText(body, "application/json"),
        HttpClient.execute,
        Effect.flatMap(
          wake
            ? HttpClientResponse.filterStatus((status) => status === 200 || status === 202)
            : HttpClientResponse.filterStatusOk,
        ),
        Effect.timeout(Duration.seconds(10)),
        // Each 202 follows a bounded wait on the same relay wake. Never replay a guest upload.
        Effect.repeat({ while: (response) => wake && response.status === 202 }),
        Effect.timeout(Duration.seconds(45)),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.provide(senderLayer),
        Effect.mapError((cause) => new AccountEventNotDelivered({ type: event.type, cause })),
        Effect.tapError((error) =>
          Effect.logWarning("Could not send an account event to the relay", {
            type: event.type,
            cause: error.cause,
          }),
        ),
      ),
  );
};
