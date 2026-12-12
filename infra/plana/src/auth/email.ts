import { sendEmail, type EmailTemplateVariables } from "@better-auth/infra/email";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export type PlanaEmail =
  | {
      readonly template: "invitation";
      readonly to: string;
      readonly subject: string;
      readonly variables: EmailTemplateVariables<"invitation">;
    }
  | {
      readonly template: "reset-password";
      readonly to: string;
      readonly subject: string;
      readonly variables: EmailTemplateVariables<"reset-password">;
    };

export class EmailSendError extends Schema.TaggedError<EmailSendError>()("EmailSendError", {
  template: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not send the ${this.template} email.`;
  }
}

export type SendPlanaEmail = (email: PlanaEmail) => Effect.Effect<void, EmailSendError>;

/** Sends through Better Auth Infra's hosted templates. */
export const makeInfraEmailSender =
  (apiKey: Redacted.Redacted<string>): SendPlanaEmail =>
  (email) =>
    Effect.tryPromise({
      try: async () => {
        const config = { apiKey: Redacted.value(apiKey) };
        const result = await sendEmail(email, config);
        if (!result.success) throw new Error(result.error ?? "The email API refused the message.");
      },
      catch: (cause) => new EmailSendError({ template: email.template, cause }),
    }).pipe(Effect.withSpan("PlanaAuth.sendEmail"));

/** Non-prod fallback when `BETTER_AUTH_API_KEY` is unset: logs metadata only, never links/tokens. */
export const makeLogEmailSender = (): SendPlanaEmail => (email) =>
  Effect.logWarning("Skipping email delivery because BETTER_AUTH_API_KEY is unset outside prod", {
    template: email.template,
    to: email.to,
    subject: email.subject,
  }).pipe(Effect.withSpan("PlanaAuth.sendEmail.noop"));
