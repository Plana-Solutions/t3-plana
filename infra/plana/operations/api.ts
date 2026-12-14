import { Schema } from "effect";
import { HttpApi, HttpApiGroup, HttpApiEndpoint } from "effect/http-api";

export const Identity = {
  slug: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
  name: Schema.NonEmptyString,
};
export const Reporting = {
  reportKey: Schema.optionalKey(Schema.String.check(Schema.isUUID(4))),
  outcomeProfile: Schema.optionalKey(Schema.Literals(["standard", "property"])),
};
export const Pinned = { ...Identity, organizationId: Schema.NonEmptyString };
export const Invitation = {
  ...Pinned,
  adminEmail: Schema.NonEmptyString,
  confirmSend: Schema.Literal(true),
};
export const Command = Schema.Union([
  Schema.Struct({
    ...Identity,
    ...Reporting,
    action: Schema.Literals(["status", "start"]),
    organizationId: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({ ...Pinned, action: Schema.Literals(["resume", "verify"]) }),
  Schema.Struct({ ...Invitation, action: Schema.Literals(["invite", "resend"]) }),
]);
export type Command = typeof Command.Type;
export const PolicyStatus = Schema.Struct({
  organizationId: Schema.NullOr(Schema.String),
  owner: Schema.Literals(["absent", "pending", "active"]),
  invited: Schema.Boolean,
  files: Schema.Boolean,
  executor: Schema.Boolean,
  email: Schema.Boolean,
  progress: Schema.NullOr(
    Schema.Struct({
      generation: Schema.Int,
      reportingId: Schema.optionalKey(Schema.NullOr(Schema.String)),
      outcomeProfile: Schema.optionalKey(Schema.String),
      step: Schema.String,
      blocked: Schema.NullOr(Schema.String),
      verifiedAt: Schema.NullOr(Schema.Number),
      executor: Schema.NullOr(Schema.Struct({ connection: Schema.String })),
    }),
  ),
});
export const Status = Schema.Struct({ ...PolicyStatus.fields, stage: Schema.String });
export const Result = Schema.Union([Status, Schema.Struct({ error: Schema.String })]);
export type Result = typeof Result.Type;
class Operations extends HttpApiGroup.make("operations").add(
  HttpApiEndpoint.post("command", "/api/command", { payload: Command, success: Result }),
) {}
export class Api extends HttpApi.make("operations").add(Operations) {}
