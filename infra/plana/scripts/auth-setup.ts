#!/usr/bin/env node

// @effect-diagnostics effectFnOpportunity:off - plain stubs of the Worker runtime
import { Postgres } from "@alchemy.run/better-auth/Postgres";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { RuntimeContext } from "alchemy";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { provisionCustomer } from "../src/auth/customers.ts";
import { makeInfraEmailSender, type SendPlanaEmail } from "../src/auth/email.ts";
import * as PlanaAuth from "../src/auth/planaAuth.ts";

export interface CustomerSetup {
  /** Without it, nothing is written and no email is sent. */
  readonly apply: boolean;
  readonly slug: string;
  readonly name: string;
  readonly adminEmail: string;
  /** Shown in the invitation email. */
  readonly inviter: { readonly name: string; readonly email: string };
  readonly sendEmail: SendPlanaEmail;
  readonly baseURL: string;
}

/** One organization per customer; its id is the policy Worker's `orgId`. */
export const setupCustomer = Effect.fn("AuthSetup.setupCustomer")(function* (setup: CustomerSetup) {
  const auth = yield* PlanaAuth.PlanaAuth;
  const raw = yield* auth.auth;
  const context = yield* Effect.promise(() => raw.$context);
  const existing = yield* Effect.promise(() =>
    context.adapter.findOne<{ id: string }>({
      model: "organization",
      where: [{ field: "slug", value: setup.slug }],
    }),
  );
  if (!setup.apply) {
    yield* Console.log(
      existing === null
        ? `[dry run] would create organization "${setup.slug}" and invite ${setup.adminEmail} as owner`
        : `[dry run] organization "${setup.slug}" exists: ${existing.id}; would invite ${setup.adminEmail} as admin unless they already have a password`,
    );
    return;
  }
  const result = yield* Effect.promise(() =>
    provisionCustomer(
      raw,
      {
        sendEmail: setup.sendEmail,
        redirectTo: `${setup.baseURL.replace(/\/+$/, "")}/set-password`,
      },
      {
        slug: setup.slug,
        name: setup.name,
        adminEmail: setup.adminEmail,
        inviter: setup.inviter,
      },
    ),
  );
  yield* Console.log(
    `Organization "${setup.slug}" ${result.created ? "created" : "exists"}: ${result.organizationId}`,
  );
  yield* Console.log(
    result.invited
      ? `Invitation sent to ${setup.adminEmail}.`
      : `${setup.adminEmail} has already set a password; no invitation sent.`,
  );
});

const CustomerSchema = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+=.+$/));

const command = Command.make(
  "auth-setup",
  {
    apply: Flag.Boolean("apply").pipe(
      Flag.withDescription("Write the changes and send the email. Without it, this is a dry run."),
      Flag.withDefault(false),
    ),
    customer: Flag.String("customer").pipe(
      Flag.withSchema(CustomerSchema),
      Flag.withDescription("The customer organization as slug=Name, for example genova=Genova."),
    ),
    admin: Flag.String("admin").pipe(
      Flag.withDescription("Email of the customer's first admin, who becomes the owner."),
    ),
  },
  Effect.fn("AuthSetup.run")(function* ({ apply, customer, admin }) {
    const [slug = "", ...nameParts] = customer.split("=");
    const baseURL = yield* Config.NonEmptyString("PLANA_AUTH_BASE_URL");
    const audience = yield* Config.NonEmptyString("PLANA_AUTH_AUDIENCE");
    const databaseUrl = yield* Config.Redacted("PLANA_AUTH_DATABASE_URL");
    const apiKey = yield* Config.option(Config.Redacted("BETTER_AUTH_API_KEY"));
    if (apply && Option.isNone(apiKey)) yield* Config.Redacted("BETTER_AUTH_API_KEY");
    const inviterEmail = yield* Config.NonEmptyString("PLANA_INVITER_EMAIL").pipe(
      Config.withDefault("noreply@planasolutions.ai"),
    );
    const sendEmail = makeInfraEmailSender(Option.getOrElse(apiKey, () => Redacted.make("")));
    yield* Console.log(`Auth database of ${baseURL}${apply ? "" : " (dry run)"}`);
    // The secret only matters for signing tokens, which this script never does.
    const settings: PlanaAuth.PlanaAuthSettings = {
      baseURL,
      audience,
      sendEmail,
      secret: Redacted.make("auth-setup"),
    };
    yield* setupCustomer({
      apply,
      slug,
      name: nameParts.join("="),
      adminEmail: admin,
      inviter: { name: "Plana", email: inviterEmail },
      sendEmail,
      baseURL,
    }).pipe(
      Effect.provide(PlanaAuth.layer(settings).pipe(Layer.provide(Postgres(databaseUrl)))),
      Effect.provideService(RuntimeContext, scriptRuntime),
    );
  }),
).pipe(
  Command.withDescription(
    [
      "Creates a customer organization and invites its first admin. Reads the auth database directly,",
      "so set PLANA_AUTH_DATABASE_URL to a Postgres URL of a read/write PlanetScale role, plus the",
      "Worker's PLANA_AUTH_BASE_URL and PLANA_AUTH_AUDIENCE. --apply also needs BETTER_AUTH_API_KEY",
      "to send the email. PLANA_INVITER_EMAIL (optional) is the sender shown in it.",
    ].join(" "),
  ),
);

const scriptRuntime = RuntimeContext.of({
  Type: "worker",
  id: "auth-setup",
  env: {},
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
});

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
