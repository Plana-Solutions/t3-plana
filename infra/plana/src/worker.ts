import { CloudflareHyperdrive } from "@alchemy.run/better-auth/CloudflareHyperdrive";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { makeInfraEmailSender } from "./auth/email.ts";
import * as PlanaAuth from "./auth/planaAuth.ts";
import { makePlanaTokenVerifier } from "./auth/planaToken.ts";
import * as PlanaDbResources from "./db.ts";
import { makePolicyHttpHandler, type OrgScopedTokens } from "./http.ts";
import { PlanaDb, PolicyKek, layerPostgres } from "./service.ts";

export class PolicyApi extends Cloudflare.Worker<PolicyApi, {}>()("PlanaPolicyApi") {}

const OrgTokensEnvSchema = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      read: Schema.optional(Schema.String),
      admin: Schema.optional(Schema.String),
    }),
  ),
);
const decodeOrgTokensEnvExit = Schema.decodeUnknownExit(OrgTokensEnvSchema);

const parseOrgTokens = (
  raw: Option.Option<Redacted.Redacted<string>>,
): Readonly<Record<string, OrgScopedTokens>> | undefined => {
  if (Option.isNone(raw)) return undefined;
  const decoded = decodeOrgTokensEnvExit(Redacted.value(raw.value));
  if (Exit.isFailure(decoded)) return undefined;
  const entries: Record<string, OrgScopedTokens> = {};
  for (const [orgId, tokens] of Object.entries(decoded.value)) {
    entries[orgId] = {
      ...(tokens.read ? { read: Redacted.make(tokens.read) } : {}),
      ...(tokens.admin ? { admin: Redacted.make(tokens.admin) } : {}),
    };
  }
  return entries;
};

export const layer = PolicyApi.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => ({
      name: stage === "prod" ? "plana-policy-api" : `plana-policy-api-${stage}`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      ...(stage === "prod"
        ? {
            domain: "policy.planasolutions.ai",
            workersDev: false,
            // Sign-in is also served from the dashboard host, so its cookie is first-party there.
            routes: [
              { pattern: "dashboard.planasolutions.ai/api/auth/*", zoneName: "planasolutions.ai" },
            ],
          }
        : {}),
    })),
  ),
  Effect.gen(function* () {
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(
      yield* PlanaDbResources.PlanaHyperdrive,
    );
    // Named statements collide behind Hyperdrive transaction pooling; use unnamed statements.
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, {
      client: { prepare: false },
    });
    const kek = yield* Config.Redacted("PLANA_POLICY_KEK");
    const readToken = yield* Config.option(Config.Redacted("PLANA_POLICY_READ_TOKEN"));
    const orgTokensRaw = yield* Config.option(Config.Redacted("PLANA_POLICY_ORG_TOKENS"));
    const allowedOriginsRaw = yield* Config.option(Config.String("PLANA_POLICY_ALLOWED_ORIGINS"));
    const authBaseUrl = yield* Config.NonEmptyString("PLANA_AUTH_BASE_URL");
    const authAudience = yield* Config.NonEmptyString("PLANA_AUTH_AUDIENCE");
    const emailApiKey = yield* Config.Redacted("BETTER_AUTH_API_KEY");
    const authSettings: PlanaAuth.PlanaAuthSettings = {
      baseURL: authBaseUrl,
      audience: authAudience,
      sendEmail: makeInfraEmailSender(emailApiKey),
    };
    const auth = yield* PlanaAuth.make(authSettings);

    const allowedOrigins = Option.match(allowedOriginsRaw, {
      onNone: () => [] as ReadonlyArray<string>,
      onSome: (value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0),
    });

    const dbLayer = Layer.succeed(PlanaDb, db);
    const appLayer = layerPostgres.pipe(
      Layer.provide([dbLayer, Layer.succeed(PolicyKek, { kek, keyVersion: 1 })]),
    );

    const fetch = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const { pathname } = new URL(request.url, "https://policy.plana.local");
      if (pathname.startsWith(`${PlanaAuth.PLANA_AUTH_BASE_PATH}/`)) return yield* auth.fetch;
      const verifyPlanaToken = yield* makePlanaTokenVerifier({
        issuer: authBaseUrl,
        audience: authAudience,
      }).pipe(Effect.provideService(PlanaAuth.PlanaAuth, auth));
      return yield* makePolicyHttpHandler({
        verifyPlanaToken,
        readToken: Option.getOrUndefined(readToken),
        orgTokens: parseOrgTokens(orgTokensRaw),
        allowedOrigins,
      }).pipe(Effect.provide(appLayer));
    });

    return { fetch };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Hyperdrive.ConnectBinding,
        // BetterAuth creates its tables at deploy through the DDL role; the Worker never uses it.
        Layer.unwrap(
          Effect.gen(function* () {
            const { migrationRole } = yield* PlanaDbResources.PlanaDatabase;
            return CloudflareHyperdrive(PlanaDbResources.PlanaHyperdrive, {
              migrate: migrationRole.connectionUrl,
            });
          }),
        ),
      ),
    ),
  ),
);

export default layer;
