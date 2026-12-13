import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export interface PlanaEmail {
  readonly template: "invitation" | "reset-password";
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export class EmailSendError extends Schema.TaggedError<EmailSendError>()("EmailSendError", {
  template: Schema.String,
}) {
  override get message(): string {
    return `Could not send the ${this.template} email.`;
  }
}

export type SendPlanaEmail = (email: PlanaEmail) => Effect.Effect<void, EmailSendError>;

export const makeResendEmailSender = (config: {
  readonly apiKey: Redacted.Redacted<string>;
  readonly from: string;
  readonly recipients?: ReadonlySet<string>;
}): SendPlanaEmail =>
  Effect.fn("PlanaAuth.sendEmail")(function* ({ template, to, subject, text }) {
    if (config.recipients && !config.recipients.has(to.toLowerCase())) {
      return yield* new EmailSendError({ template });
    }
    yield* HttpClientRequest.post("https://api.resend.com/emails").pipe(
      HttpClientRequest.bearerToken(config.apiKey),
      HttpClientRequest.bodyJsonUnsafe({ from: config.from, to: [to], subject, text }),
      HttpClient.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.timeout("10 seconds"),
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.mapError(() => new EmailSendError({ template })),
    );
  });

export const makeLogEmailSender = (): SendPlanaEmail => (email) =>
  Effect.logWarning("Email delivery is disabled outside prod", { template: email.template });
