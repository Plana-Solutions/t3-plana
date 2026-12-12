#!/usr/bin/env node

import * as NodeUtil from "node:util";

import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { PLANA_AUTH_BASE_PATH } from "../src/auth/planaAuth.ts";

export interface CustomerSetup {
  /** Without it, nothing is written and no email is sent. */
  readonly apply: boolean;
  readonly slug: string;
  readonly name: string;
  readonly adminEmail: string;
  /** Shown in the invitation email. */
  readonly inviterEmail: string;
  readonly baseURL: string;
  readonly setupToken: Redacted.Redacted<string>;
}

const CustomerResult = Schema.Struct({
  organizationId: Schema.NullOr(Schema.String),
  created: Schema.Boolean,
  invited: Schema.Boolean,
});

/** One organization per customer; its id is the policy Worker's `orgId`. */
export const setupCustomer = Effect.fn("AuthSetup.setupCustomer")(function* (setup: CustomerSetup) {
  const url = `${setup.baseURL.replace(/\/+$/, "")}${PLANA_AUTH_BASE_PATH}/plana/provision-customer`;
  const result = yield* HttpClientRequest.post(url).pipe(
    HttpClientRequest.bearerToken(Redacted.value(setup.setupToken)),
    HttpClientRequest.bodyJsonUnsafe({
      slug: setup.slug,
      name: setup.name,
      adminEmail: setup.adminEmail,
      inviterEmail: setup.inviterEmail,
      apply: setup.apply,
    }),
    HttpClient.execute,
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(CustomerResult)),
  );
  if (!setup.apply) {
    yield* Console.log(
      result.organizationId === null
        ? `[dry run] would create organization "${setup.slug}" and invite ${setup.adminEmail} as owner`
        : `[dry run] organization "${setup.slug}" exists: ${result.organizationId}; would invite ${setup.adminEmail} as admin unless they already have a password`,
    );
    return result;
  }
  yield* Console.log(
    `Organization "${setup.slug}" ${result.created ? "created" : "exists"}: ${result.organizationId}`,
  );
  yield* Console.log(
    result.invited
      ? `Invitation sent to ${setup.adminEmail}.`
      : `${setup.adminEmail} has already set a password; no invitation sent.`,
  );
  return result;
});

const USAGE = [
  "Usage: node scripts/auth-setup.ts --customer <slug>=<Name> --admin <email> [--apply]",
  "",
  "Creates a customer organization and invites its first admin through the deployed policy Worker,",
  "which writes its D1 auth database and sends the email. Without --apply it is a dry run.",
  "Env: PLANA_AUTH_BASE_URL (the Worker's auth origin), PLANA_AUTH_SETUP_TOKEN (the Worker's value",
  "of the same name), PLANA_INVITER_EMAIL (optional sender shown in the email).",
].join("\n");

export const parseCustomerFlag = (customer: string) => {
  const match = /^([a-z0-9-]+)=(.+)$/.exec(customer);
  return match === null ? null : { slug: match[1]!, name: match[2]! };
};

const run = Effect.fn("AuthSetup.run")(function* (argv: ReadonlyArray<string>) {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      apply: { type: "boolean", default: false },
      customer: { type: "string" },
      admin: { type: "string" },
    },
  });
  const customer = parseCustomerFlag(values.customer ?? "");
  if (customer === null || values.admin === undefined) {
    return yield* Console.error(USAGE);
  }
  const baseURL = yield* Config.NonEmptyString("PLANA_AUTH_BASE_URL");
  yield* Console.log(`Auth of ${baseURL}${values.apply ? "" : " (dry run)"}`);
  yield* setupCustomer({
    apply: values.apply,
    ...customer,
    adminEmail: values.admin.trim().toLowerCase(),
    inviterEmail: yield* Config.NonEmptyString("PLANA_INVITER_EMAIL").pipe(
      Config.withDefault("noreply@planasolutions.ai"),
    ),
    baseURL,
    setupToken: yield* Config.Redacted("PLANA_AUTH_SETUP_TOKEN"),
  });
});

if (import.meta.main) {
  void Effect.runPromise(run(process.argv.slice(2)).pipe(Effect.provide(FetchHttpClient.layer)));
}
