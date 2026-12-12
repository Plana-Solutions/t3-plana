import { sendEmail, type EmailTemplateVariables } from "@better-auth/infra/email";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export type PlanaEmail = {
  readonly [K in "invitation" | "reset-password"]: {
    readonly template: K;
    readonly to: string;
    readonly subject: string;
    readonly variables: EmailTemplateVariables<K>;
  };
}["invitation" | "reset-password"];

export class EmailSendError extends Schema.TaggedError<EmailSendError>()("EmailSendError", {
  template: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not send the ${this.template} email.`;
  }
}

export type SendPlanaEmail = (email: PlanaEmail) => Effect.Effect<void, EmailSendError>;

export const makeInfraEmailSender =
  (apiKey: Redacted.Redacted<string>): SendPlanaEmail =>
  (email) =>
    Effect.tryPromise({
      try: async () => {
        const result = await sendEmail(email, { apiKey: Redacted.value(apiKey) });
        if (!result.success) throw new Error(result.error ?? "The email API refused the message.");
      },
      catch: (cause) => new EmailSendError({ template: email.template, cause }),
    }).pipe(Effect.withSpan("PlanaAuth.sendEmail"));

export const makeLogEmailSender = (): SendPlanaEmail => (email) =>
  Effect.logWarning("Skipping email delivery because BETTER_AUTH_API_KEY is unset outside prod", {
    template: email.template,
    to: email.to,
    subject: email.subject,
  }).pipe(Effect.withSpan("PlanaAuth.sendEmail.noop"));
