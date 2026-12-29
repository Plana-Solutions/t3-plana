#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command, Flag, Prompt } from "effect/cli";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { BaseApp, MunicipalityCode, ReportKey } from "../src/provisioning/model.ts";
import { CustomerResult, type CustomerInput } from "../src/auth/customers.ts";
import { PLANA_AUTH_BASE_PATH } from "../src/auth/planaAuth.ts";

const encodeResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const ErrorResponse = Schema.Struct({ message: Schema.String });

export type CustomerSetup = CustomerInput & {
  readonly baseURL: string;
  readonly setupToken: Redacted.Redacted<string>;
};

export const setupCustomer = Effect.fn("AuthSetup.setupCustomer")(function* ({
  baseURL,
  setupToken,
  ...body
}: CustomerSetup) {
  const url = new URL(PLANA_AUTH_BASE_PATH + "/plana/customer-setup", baseURL);
  if (url.protocol !== "https:") return yield* Effect.fail("Policy URL must use HTTPS");
  const response = yield* HttpClientRequest.post(url).pipe(
    HttpClientRequest.bearerToken(Redacted.value(setupToken)),
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute,
    Effect.mapError(() => "Policy request failed. Check status before retrying."),
  );
  if (response.status !== 200) {
    const message = yield* HttpClientResponse.schemaBodyJson(ErrorResponse)(response).pipe(
      Effect.map((body) => body.message),
      Effect.orElseSucceed(() => "Check stage, Worker version and setup token"),
    );
    return yield* Effect.fail(`Customer setup failed (${response.status}): ${message}`);
  }
  return yield* HttpClientResponse.schemaBodyJson(CustomerResult)(response).pipe(
    Effect.mapError(() => "Unexpected response from the Policy Worker"),
  );
});

export const parseCustomerFlag = (customer: string) => {
  const match = /^([a-z0-9-]+)=(.+)$/.exec(customer);
  return match === null ? null : { slug: match[1]!, name: match[2]! };
};

const command = Command.make(
  "auth-setup",
  {
    stage: Flag.Literals("stage", ["dev", "staging", "prod"]),
    customer: Flag.String("customer").pipe(Flag.withDescription("slug=Company name")),
    baseApp: Flag.Literals("base-app", BaseApp.literals).pipe(Flag.optional),
    municipalityCode: Flag.String("municipality-code").pipe(
      Flag.withSchema(MunicipalityCode),
      Flag.optional,
    ),
    reportKey: Flag.String("report-key").pipe(Flag.withSchema(ReportKey), Flag.optional),
    outcomeProfile: Flag.Literals("outcomes", ["standard", "property"]).pipe(Flag.optional),
    org: Flag.String("org").pipe(Flag.optional),
    action: Flag.Literals("action", [
      "start",
      "status",
      "resume",
      "verify",
      "consent",
      "invite",
      "resend",
    ]).pipe(Flag.withDefault("start" as const)),
    admin: Flag.String("admin").pipe(Flag.optional),
    apply: Flag.Boolean("apply").pipe(Flag.withDefault(false)),
  },
  Effect.fn("AuthSetup.run")(function* ({
    stage,
    customer,
    org,
    action,
    admin,
    apply,
    reportKey,
    baseApp,
    municipalityCode,
    outcomeProfile,
  }) {
    const municipal = Option.getOrUndefined(baseApp) === "municipality";
    if (action !== "start" && Option.isSome(baseApp))
      return yield* Effect.fail("Choose --base-app only at start.");
    if (municipal !== Option.isSome(municipalityCode))
      return yield* Effect.fail(
        "Use --municipality-code only with --base-app municipality. Both are required together.",
      );
    if (action !== "start" && (Option.isSome(reportKey) || Option.isSome(outcomeProfile)))
      return yield* Effect.fail("Reporting and outcomes can only be selected at start.");
    const identity = parseCustomerFlag(customer);
    if (!identity) return yield* Effect.fail("Use --customer slug=Name");
    const organizationId = Option.getOrUndefined(org);
    const adminEmail = Option.getOrUndefined(admin)?.trim().toLowerCase();
    const invites = action === "invite" || action === "resend";
    if ((invites ? !adminEmail : Option.isSome(admin)) || (action !== "start" && !organizationId)) {
      return yield* Effect.fail("Pin --org after start. Supply --admin only for invite or resend.");
    }
    const consentCallback =
      action === "consent" && apply
        ? Redacted.value(
            yield* Prompt.Password({ message: "Paste the loopback redirect URL here" }),
          )
        : undefined;
    const baseURL = yield* Config.NonEmptyString("PLANA_POLICY_URL");
    const result = yield* setupCustomer({
      ...identity,
      ...(Option.isSome(reportKey) && { reportKey: reportKey.value }),
      ...(Option.isSome(outcomeProfile) && { outcomeProfile: outcomeProfile.value }),
      stage,
      apply: apply && action !== "status",
      ...(!invites ? { action: municipal ? "start-municipality" : action } : {}),
      ...(Option.isSome(municipalityCode) && { municipalityCode: municipalityCode.value }),
      ...(consentCallback !== undefined ? { consentCallback } : {}),
      baseURL,
      ...(organizationId !== undefined ? { organizationId } : {}),
      ...(invites && adminEmail
        ? {
            invitation: {
              action,
              adminEmail,
              inviterEmail: yield* Config.NonEmptyString("PLANA_INVITER_EMAIL").pipe(
                Config.withDefault("noreply@planasolutions.ai"),
              ),
            },
          }
        : {}),
      setupToken: yield* Config.Redacted("PLANA_AUTH_SETUP_TOKEN"),
    });
    yield* Console.log(
      yield* encodeResult({
        stage,
        action,
        slug: identity.slug,
        dryRun: !apply || action === "status",
        ...result,
      }),
    );
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provide(Layer.merge(FetchHttpClient.layer, NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
