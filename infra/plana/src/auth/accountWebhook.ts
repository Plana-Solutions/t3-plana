import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { RELAY_ACCOUNT_WEBHOOK_PATH } from "@t3tools/contracts/relay";
import { signStandardWebhook } from "@t3tools/shared/planaWebhook";

export const AccountEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("sandbox.wake"),
    data: Schema.Struct({ id: Schema.NonEmptyString }),
  }),
  Schema.Struct({
    type: Schema.Literals(["user.created", "member.removed", "member.check"]),
    data: Schema.Struct({
      id: Schema.String,
      orgId: Schema.String,
      memberId: Schema.optionalKey(Schema.NonEmptyString),
    }),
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
  { type: Schema.String, status: Schema.optional(Schema.Number), cause: Schema.Defect() },
) {}

export type SendAccountEvent = (
  event: AccountEvent,
) => Effect.Effect<void, AccountEventNotDelivered>;

export const ACCOUNT_WEBHOOK_PATH = RELAY_ACCOUNT_WEBHOOK_PATH;

export const signAccountWebhook = Effect.fn("AccountWebhook.sign")(function* (input: {
  readonly secret: Redacted.Redacted<string>;
  readonly id: string;
  readonly timestamp: number;
  readonly body: string;
}) {
  return yield* signStandardWebhook({
    secret: Redacted.value(input.secret),
    webhookId: input.id,
    webhookTimestamp: input.timestamp,
    rawBody: input.body,
  });
});

const senderLayer = Layer.mergeAll(FetchHttpClient.layer, SecureRandom.layerWebCrypto);

export const makeAccountWebhookSender = ({
  relayUrl,
  secret,
}: {
  readonly relayUrl: string | undefined;
  readonly secret: Redacted.Redacted<string> | undefined;
}): SendAccountEvent => {
  if (relayUrl === undefined || secret === undefined) {
    return Effect.fn("AccountWebhook.skip")(function* (event) {
      if (event.type === "member.removed" || event.type === "member.check") {
        return yield* new AccountEventNotDelivered({
          type: event.type,
          cause: "Relay webhook is disabled",
        });
      }
      yield* Effect.logInfo(
        "Account webhook is off: set T3CODE_RELAY_URL and PLANA_ACCOUNT_WEBHOOK_SECRET",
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
          // Older relays acknowledge unknown events with 204, which cannot authorize a membership change.
          event.type === "member.removed" || event.type === "member.check"
            ? HttpClientResponse.filterStatus((status) => status === 200)
            : wake
              ? HttpClientResponse.filterStatus((status) => status === 200 || status === 202)
              : HttpClientResponse.filterStatusOk,
        ),
        Effect.timeout(Duration.seconds(event.type === "member.removed" ? 40 : 10)),
        // Each 202 follows a bounded wait on the same relay wake. Never replay a guest upload.
        Effect.repeat({ while: (response) => wake && response.status === 202 }),
        Effect.timeout(Duration.seconds(45)),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.provide(senderLayer),
        Effect.mapError(
          (cause) =>
            new AccountEventNotDelivered({
              type: event.type,
              cause,
              status: HttpClientError.isHttpClientError(cause) ? cause.response?.status : undefined,
            }),
        ),
        Effect.tapError((error) =>
          Effect.logWarning("Could not send an account event to the relay", {
            type: event.type,
            cause: error.cause,
          }),
        ),
      ),
  );
};
