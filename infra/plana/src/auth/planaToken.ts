import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { RuntimeContext } from "alchemy";

import { PlanaAuth } from "./planaAuth.ts";
import { primaryRole } from "@t3tools/shared/planaRoles";

export class PlanaTokenRejected extends Schema.TaggedError<PlanaTokenRejected>()(
  "PlanaTokenRejected",
  { cause: Schema.Defect() },
) {}

const Claims = Schema.Struct({
  sub: Schema.String,
  act: Schema.optional(Schema.Struct({ sub: Schema.NonEmptyString })),
  org_id: Schema.optional(Schema.NullOr(Schema.String)),
  org_role: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeKeySet = Schema.decodeUnknownEffect(Jwks.KeySet);
const cryptoLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

export const makePolicyAuth = Effect.fn("PlanaToken.makePolicyAuth")(function* (config: {
  readonly issuer: string;
  readonly audience: string;
}) {
  const auth = yield* PlanaAuth;
  const withRuntime = Effect.provideService(RuntimeContext, yield* RuntimeContext);
  const issuer = config.issuer.replace(/\/+$/, "");
  const verifyPlanaToken = Effect.fn("PolicyHttp.verifyPlanaToken")(
    function* (token: string) {
      const keySet = yield* auth.api.getJwks().pipe(Effect.flatMap(decodeKeySet));
      const { claims } = yield* Jwt.verifyWithKeySet(Claims, token, {
        issuer,
        audience: config.audience,
        algorithms: ["EdDSA"],
      }).pipe(Effect.provideServiceEffect(Jwks.Jwks, Jwks.makeLocal(keySet)));
      return {
        userId: claims.sub,
        ...(claims.act && { operatorId: claims.act.sub }),
        orgId: claims.org_id ?? null,
        orgRole: primaryRole(claims.org_role),
      };
    },
    (effect) =>
      effect.pipe(
        Effect.provide(cryptoLayer),
        withRuntime,
        Effect.mapError((cause) => new PlanaTokenRejected({ cause })),
      ),
  );
  return {
    verifyPlanaToken,
    listUserOrganizations: Effect.fn("PlanaAuth.listUserOrganizations")(
      function* (userId: string) {
        const { adapter } = yield* auth.context;
        const members = yield* Effect.promise(() =>
          adapter.findMany<{ id: string; organizationId: string; createdAt: Date }>({
            model: "member",
            where: [{ field: "userId", value: userId }],
          }),
        );
        return members.map(({ id, organizationId, createdAt }) => ({
          id,
          organizationId,
          joinedAt: createdAt.getTime(),
        }));
      },
      withRuntime,
      Effect.scoped,
    ),

    resolveUserOrgRole: Effect.fn("PlanaAuth.resolveUserOrgRole")(
      function* ({ userId, orgId }: { readonly userId: string; readonly orgId: string }) {
        const { adapter } = yield* auth.context;
        const member = yield* Effect.promise(() =>
          adapter.findOne<{ role: string }>({
            model: "member",
            where: [
              { field: "userId", value: userId },
              { field: "organizationId", value: orgId },
            ],
          }),
        );
        return member?.role ?? null;
      },
      withRuntime,
      Effect.scoped,
    ),

    canInspect: (userId: string) =>
      auth.api
        .userHasPermission({ body: { userId, permissions: { orchestration: ["inspect"] } } })
        .pipe(
          withRuntime,
          Effect.map((result) => result.success),
          Effect.orElseSucceed(() => false),
        ),
  };
});

export type PolicyAuth = Effect.Success<ReturnType<typeof makePolicyAuth>>;
