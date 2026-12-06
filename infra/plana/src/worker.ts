import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PlanaCrypto from "./crypto.ts";
import * as PlanaDbResources from "./db.ts";
import { makePolicyRouterLayer } from "./http.ts";
import * as PolicyService from "./service.ts";

export class PolicyApi extends Cloudflare.Worker<PolicyApi, {}>()("PlanaPolicyApi") {}

const OrgTokensEnvSchema = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      read: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
      admin: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString)),
    }),
  ),
);

const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: Effect.fn("HttpPlatform.fileResponse")(function () {
    return Effect.die("Policy API does not serve filesystem responses");
  }),
  fileWebResponse: Effect.fn("HttpPlatform.fileWebResponse")(function () {
    return Effect.die("Policy API does not serve file responses");
  }),
});

export const layer = PolicyApi.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => ({
      name: stage === "prod" ? "plana-policy-api" : `plana-policy-api-${stage}`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      // PlanetScale `eu-central` lives in AWS `eu-central-1`; run beside the DB instead of at the user's edge.
      placement: { region: "aws:eu-central-1" },
      observability: {
        enabled: true,
        // Keep invocation logs off so bearer tokens or query/request metadata are never auto-captured.
        logs: { enabled: true, invocationLogs: false },
      },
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
    const adminToken = yield* Config.Redacted("PLANA_POLICY_ADMIN_TOKEN");
    const readToken = yield* Config.option(Config.Redacted("PLANA_POLICY_READ_TOKEN"));
    const orgTokens = yield* Config.option(
      Config.schema(OrgTokensEnvSchema, "PLANA_POLICY_ORG_TOKENS"),
    );
    const allowedOriginsRaw = yield* Config.option(Config.String("PLANA_POLICY_ALLOWED_ORIGINS"));

    const allowedOrigins = Option.match(allowedOriginsRaw, {
      onNone: () => [] as ReadonlyArray<string>,
      onSome: (value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0),
    });

    const cryptoLayer = PlanaCrypto.layerWebCrypto.pipe(
      Layer.provide(Layer.succeed(PlanaCrypto.PolicyKek, { kek, keyVersion: 1 })),
    );
    const serviceLayer = PolicyService.layer.pipe(
      Layer.provideMerge(
        PolicyService.layerPostgresRepository.pipe(
          Layer.provide(Layer.succeed(PlanaDbResources.PlanaDb, db)),
        ),
      ),
      Layer.provideMerge(cryptoLayer),
      Layer.provide(SecureRandom.layerWebCrypto),
    );

    const fetch = makePolicyRouterLayer({
      adminToken,
      readToken: Option.getOrUndefined(readToken),
      orgTokens: Option.getOrUndefined(orgTokens),
      allowedOrigins,
    }).pipe(
      Layer.provide([Etag.layerWeak, layerHttpPlatformNotSupported, serviceLayer]),
      HttpRouter.toHttpEffect,
    );

    return { fetch };
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
);

export default layer;
