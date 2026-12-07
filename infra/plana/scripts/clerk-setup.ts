#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Pinned so a re-run sends the same requests. */
const CLERK_CLI = "clerk@4.6.0";

/** The CLI sign-in callback `t3 connect login` listens on (apps/server/src/cloud). */
const CLI_OAUTH_REDIRECT_URI = "http://127.0.0.1:34338/callback";
const CLI_OAUTH_SCOPES = "openid profile email offline_access";

export class ClerkCliFailedError extends Schema.TaggedError<ClerkCliFailedError>()(
  "ClerkCliFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `clerk ${this.command} exited with code ${this.exitCode}.`;
  }
}

export class ClerkResponseError extends Schema.TaggedError<ClerkResponseError>()(
  "ClerkResponseError",
  { command: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read the response of clerk ${this.command}.`;
  }
}

/**
 * Where the settings go. With `app`, credentials come from `clerk auth login` or
 * CLERK_PLATFORM_API_KEY. Without it, the CLI uses the instance's CLERK_SECRET_KEY, which
 * reaches the Backend API only: sign-up mode is then left for the dashboard.
 */
export interface ClerkTarget {
  readonly app: { readonly appId: string; readonly instance: string } | null;
  readonly apply: boolean;
}

export const relayJwtTemplateClaims = (audience: string) => ({
  aud: audience,
  // Null when the session has no active organization; the policy Worker then refuses admin access.
  org_id: "{{org.id}}",
  org_role: "{{org.role}}",
});

export const cliOAuthApplicationSettings = {
  public: true,
  pkce_required: true,
  device_authorization_grant_enabled: true,
  redirect_uris: [CLI_OAUTH_REDIRECT_URI],
  scopes: CLI_OAUTH_SCOPES,
} as const;

const runClerk = Effect.fn("ClerkSetup.runClerk")(function* (
  target: ClerkTarget,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "npx",
      [
        "--yes",
        CLERK_CLI,
        ...args,
        ...(target.app ? ["--app", target.app.appId, "--instance", target.app.instance] : []),
        "--mode",
        "agent",
      ],
      // `clerk api` reads a request body from an open stdin, so it gets none.
      { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
    ),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* new ClerkCliFailedError({ command: args[0] ?? "", exitCode: Number(exitCode) });
  }
  return stdout;
});

const readJson = <S extends Schema.Top>(command: string, schema: S, stdout: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(stdout).pipe(
    Effect.mapError((cause) => new ClerkResponseError({ command, cause })),
  );

/** Backend API lists come back either bare or as `{ data }`, depending on the endpoint. */
const listOf = <S extends Schema.Top>(item: S) =>
  Schema.Union([Schema.Array(item), Schema.Struct({ data: Schema.Array(item) })]);
const itemsOf = <A>(list: ReadonlyArray<A> | { readonly data: ReadonlyArray<A> }) =>
  Array.isArray(list) ? list : (list as { readonly data: ReadonlyArray<A> }).data;

/** Writes go through `clerk api`; without `--apply` they are only printed. */
const writeApi = Effect.fn("ClerkSetup.writeApi")(function* (
  target: ClerkTarget,
  method: "POST" | "PATCH",
  endpoint: string,
  body: unknown,
) {
  yield* Console.log(`${target.apply ? "" : "[dry run] "}${method} ${endpoint}`);
  const json = yield* encodeJson(body).pipe(
    Effect.mapError((cause) => new ClerkResponseError({ command: `api ${endpoint}`, cause })),
  );
  return yield* runClerk(target, [
    "api",
    endpoint,
    "-X",
    method,
    "-d",
    json,
    ...(target.apply ? ["--yes"] : ["--dry-run"]),
  ]);
});

const hasSameClaims = (
  current: Readonly<Record<string, unknown>>,
  wanted: Readonly<Record<string, string>>,
): boolean =>
  Object.keys(current).length === Object.keys(wanted).length &&
  Object.entries(wanted).every(([key, value]) => current[key] === value);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const InstanceConfigSchema = Schema.Struct({
  organization_settings: Schema.Record(Schema.String, Schema.Unknown),
});

const IdSchema = Schema.Struct({ id: Schema.String });

export const applyInstanceConfig = Effect.fn("ClerkSetup.applyInstanceConfig")(function* (
  target: ClerkTarget,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(import.meta.dirname, "..", "clerk", "instance-config.json");
  yield* Console.log(`${target.apply ? "" : "[dry run] "}config patch ${file}`);
  // The Backend API has no route for sign-up mode, so a secret key patches the rest.
  const input =
    target.app === null
      ? [
          "--json",
          yield* encodeJson({
            organization_settings: (yield* readJson(
              "config patch",
              InstanceConfigSchema,
              yield* fs.readFileString(file),
            )).organization_settings,
          }).pipe(
            Effect.mapError((cause) => new ClerkResponseError({ command: "config patch", cause })),
          ),
        ]
      : ["--file", file];
  if (target.app === null) {
    yield* Console.log("Sign-up mode is not set with a secret key; check it is Invite-only.");
  }
  const output = yield* runClerk(target, [
    "config",
    "patch",
    ...input,
    ...(target.apply ? ["--yes"] : ["--dry-run"]),
  ]);
  yield* Console.log(output.trim());
});

export const ensureJwtTemplate = Effect.fn("ClerkSetup.ensureJwtTemplate")(function* (
  target: ClerkTarget,
  name: string,
  audience: string,
) {
  const Template = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    claims: Schema.Record(Schema.String, Schema.Unknown),
  });
  const templates = itemsOf(
    yield* readJson(
      "api /jwt_templates",
      listOf(Template),
      yield* runClerk(target, ["api", "/jwt_templates"]),
    ),
  );
  const claims = relayJwtTemplateClaims(audience);
  const existing = templates.find((template) => template.name === name);
  if (existing === undefined) {
    yield* writeApi(target, "POST", "/jwt_templates", { name, claims });
  } else if (!hasSameClaims(existing.claims, claims)) {
    // Replaces the claims, so a claim added by hand in the dashboard is dropped here.
    yield* writeApi(target, "PATCH", `/jwt_templates/${existing.id}`, { name, claims });
  } else {
    yield* Console.log(`JWT template "${name}" is up to date.`);
  }
});

export const ensureCliOAuthApplication = Effect.fn("ClerkSetup.ensureCliOAuthApplication")(
  function* (target: ClerkTarget, name: string) {
    const Application = Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      client_id: Schema.String,
      public: Schema.optional(Schema.NullOr(Schema.Boolean)),
      pkce_required: Schema.optional(Schema.NullOr(Schema.Boolean)),
      device_authorization_grant_enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
      redirect_uris: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
      scopes: Schema.optional(Schema.NullOr(Schema.String)),
    });
    const applications = itemsOf(
      yield* readJson(
        "api /oauth_applications",
        listOf(Application),
        yield* runClerk(target, ["api", "/oauth_applications"]),
      ),
    );
    const existing = applications.find((application) => application.name === name);
    const wantedScopes = new Set(CLI_OAUTH_SCOPES.split(" "));
    const existingScopes = new Set((existing?.scopes ?? "").split(" ").filter(Boolean));
    const upToDate =
      existing !== undefined &&
      existing.public === true &&
      existing.pkce_required === true &&
      existing.device_authorization_grant_enabled === true &&
      (existing.redirect_uris ?? []).includes(CLI_OAUTH_REDIRECT_URI) &&
      [...wantedScopes].every((scope) => existingScopes.has(scope));
    const output =
      existing === undefined
        ? yield* writeApi(target, "POST", "/oauth_applications", {
            name,
            ...cliOAuthApplicationSettings,
          })
        : upToDate
          ? ""
          : yield* writeApi(target, "PATCH", `/oauth_applications/${existing.id}`, {
              ...cliOAuthApplicationSettings,
              // Keeps redirects and scopes another client of this app registered.
              redirect_uris: [
                ...new Set([...(existing.redirect_uris ?? []), CLI_OAUTH_REDIRECT_URI]),
              ],
              scopes: [...new Set([...existingScopes, ...wantedScopes])].join(" "),
            });
    if (upToDate) yield* Console.log(`OAuth application "${name}" is up to date.`);
    // Only the public client id is printed; the response is never echoed.
    const clientId =
      existing?.client_id ??
      (target.apply
        ? (yield* readJson(
            "api /oauth_applications",
            Schema.Struct({ client_id: Schema.String }),
            output,
          )).client_id
        : "(created on --apply)");
    yield* Console.log(`T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=${clientId}`);
  },
);

/** One Clerk organization per customer; its id is the policy Worker's `orgId`. */
export const ensureCustomerOrganization = Effect.fn("ClerkSetup.ensureCustomerOrganization")(
  function* (target: ClerkTarget, customer: { readonly slug: string; readonly name: string }) {
    const listed = yield* runClerk(target, [
      "api",
      `/organizations?query=${encodeURIComponent(customer.slug)}`,
    ]).pipe(
      // A dry run has not turned organizations on yet, so Clerk refuses the lookup.
      Effect.catchTags({
        ClerkCliFailedError: (error) => (target.apply ? Effect.fail(error) : Effect.succeed("[]")),
      }),
    );
    const organizations = itemsOf(
      yield* readJson(
        "api /organizations",
        listOf(Schema.Struct({ id: Schema.String, slug: Schema.NullOr(Schema.String) })),
        listed,
      ),
    );
    const existing = organizations.find((organization) => organization.slug === customer.slug);
    if (existing !== undefined) {
      yield* Console.log(`Organization "${customer.slug}" exists: ${existing.id}`);
      return;
    }
    const output = yield* writeApi(target, "POST", "/organizations", customer);
    if (target.apply) {
      const created = yield* readJson("api /organizations", IdSchema, output);
      yield* Console.log(`Organization "${customer.slug}" created: ${created.id}`);
    }
  },
);

const CustomerSchema = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+=.+$/));

const command = Command.make(
  "clerk-setup",
  {
    apply: Flag.Boolean("apply").pipe(
      Flag.withDescription("Write the changes. Without it, every write is a dry run."),
      Flag.withDefault(false),
    ),
    customers: Flag.String("customer").pipe(
      Flag.withSchema(CustomerSchema),
      Flag.withDescription("A customer organization as slug=Name, for example genova=Genova."),
      Flag.atLeast(0),
    ),
  },
  Effect.fn("ClerkSetup.run")(function* ({ apply, customers }) {
    const appId = yield* Config.option(Config.NonEmptyString("CLERK_APP_ID"));
    if (Option.isNone(appId)) {
      // Fails here, not in the CLI, when neither way to reach Clerk is set.
      yield* Config.Redacted("CLERK_SECRET_KEY");
    }
    const target: ClerkTarget = {
      app: Option.isSome(appId)
        ? {
            appId: appId.value,
            instance: yield* Config.NonEmptyString("CLERK_INSTANCE").pipe(
              Config.withDefault("dev"),
            ),
          }
        : null,
      apply,
    };
    const templateName = yield* Config.NonEmptyString("T3CODE_CLERK_JWT_TEMPLATE").pipe(
      Config.withDefault("t3-relay"),
    );
    const audience = yield* Config.NonEmptyString("CLERK_JWT_AUDIENCE").pipe(
      Config.withDefault("t3-code-relay"),
    );
    const oauthAppName = yield* Config.option(Config.NonEmptyString("CLERK_CLI_OAUTH_APP_NAME"));
    const where = target.app
      ? `Clerk app ${target.app.appId}, instance ${target.app.instance}`
      : "The Clerk instance of CLERK_SECRET_KEY";
    yield* Console.log(`${where}${apply ? "" : " (dry run)"}`);
    yield* applyInstanceConfig(target);
    yield* ensureJwtTemplate(target, templateName, audience);
    yield* ensureCliOAuthApplication(
      target,
      Option.getOrElse(oauthAppName, () => "Plana CLI"),
    );
    for (const customer of customers) {
      const [slug = "", ...name] = customer.split("=");
      yield* ensureCustomerOrganization(target, { slug, name: name.join("=") });
    }
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
