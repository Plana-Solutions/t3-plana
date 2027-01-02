import * as Clock from "effect/Clock";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const search = Schema.Struct({
  operation: Schema.Literal("lookup"),
  kind: Schema.Literals(["address", "property"]),
  query: Schema.Trimmed.check(Schema.isMinLength(3), Schema.isMaxLength(100)),
  id: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/i))),
});
interface Credentials {
  readonly apps: ReadonlySet<string>;
  readonly production: boolean;
  readonly id: Redacted.Redacted<string>;
  readonly secret: Redacted.Redacted<string>;
}
const token = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    access_token: Schema.NonEmptyString,
    expires_in: Schema.Number,
  }),
);
const addresses = HttpClientResponse.schemaBodyJson(
  Schema.Array(
    Schema.Struct({
      adress: Schema.NonEmptyString,
      objektidentitet: Schema.NonEmptyString,
    }),
  ),
);
const properties = HttpClientResponse.schemaBodyJson(
  Schema.Array(
    Schema.Struct({
      beteckning: Schema.NonEmptyString,
      registerenhet: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
      registerenhetstyp: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);
const details = HttpClientResponse.schemaBodyJson(
  Schema.Struct({ features: Schema.Array(Schema.Unknown) }),
);
const isPropertyFeature = Schema.is(
  Schema.Struct({
    id: Schema.String,
    properties: Schema.Struct({
      registerenhetsreferens: Schema.Struct({
        typ: Schema.Literal("Fastighet"),
        beteckning: Schema.NonEmptyString,
        objektidentitet: Schema.NonEmptyString,
      }),
    }),
  }),
);
export const makeRegistry = Effect.fn("Registry.make")(function* (client: Credentials) {
  // Only share completed grants. In-flight HTTP work belongs to its Worker request.
  const cached = yield* Ref.make<{ accessToken: string; expiresAt: number } | undefined>(undefined);
  const authorize = Effect.fn("Registry.authorize")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const current = yield* Ref.get(cached);
    if (current && current.expiresAt > now) return current;
    const response = yield* HttpClientRequest.post(
      client.production
        ? "https://apimanager.lantmateriet.se/oauth2/token"
        : "https://apimanager-ver.lantmateriet.se/oauth2/token",
    ).pipe(
      HttpClientRequest.basicAuth(client.id, client.secret),
      HttpClientRequest.bodyUrlParams({
        grant_type: "client_credentials",
        scope: "belagenhetsadress_direkt_v42_read registerbeteckning_direkt_v5_read",
      }),
      HttpClient.execute,
    );
    if (response.status !== 200) return yield* Effect.fail("Registry authorization failed");
    const result = yield* token(response);
    const grant = {
      accessToken: result.access_token,
      expiresAt: now + (result.expires_in - 60) * 1000,
    };
    yield* Ref.update(cached, (previous) =>
      previous && previous.expiresAt > grant.expiresAt ? previous : grant,
    );
    return grant;
  });
  const lookup = Effect.fn("Registry.lookup")(
    function* (input: typeof search.Type) {
      const address = input.kind === "address";
      const query = address ? input.query.replace(/\s*,\s*/gu, " ").trim() : input.query;
      if (query.length < 3) {
        if (input.id) return yield* Effect.fail("Selection outside search results");
        return { items: [] };
      }
      const grant = yield* authorize();
      const get = Effect.fn("Registry.get")(function* (
        path: string,
        params: Record<string, string>,
      ) {
        const response = yield* HttpClientRequest.get(
          (client.production ? "https://api.lantmateriet.se" : "https://api-ver.lantmateriet.se") +
            "/distribution/produkter/" +
            path,
        ).pipe(
          HttpClientRequest.setUrlParams(params),
          HttpClientRequest.bearerToken(grant.accessToken),
          HttpClientRequest.acceptJson,
          HttpClient.execute,
        );
        if (response.status === 401) {
          yield* Ref.update(cached, (current) => (current === grant ? undefined : current));
          return yield* Effect.fail("Registry token expired" as const);
        }
        if (response.status !== 200) return yield* Effect.fail("Registry unavailable");
        return response;
      });
      const scope = { maxHits: "10" };
      const items = address
        ? (yield* addresses(
            yield* get("belagenhetsadress/v4.2/referens/fritext", {
              ...scope,
              adress: query,
            }),
          )).map((row) => ({ id: row.objektidentitet, label: row.adress }))
        : (yield* properties(
            yield* get("registerbeteckning/v5/referens/fritext", {
              ...scope,
              beteckning: query,
              status: "gällande",
            }),
          )).flatMap((row) =>
            row.registerenhetstyp === "Fastighet" && row.registerenhet
              ? [{ id: row.registerenhet, label: row.beteckning }]
              : [],
          );
      if (!input.id) return { items };
      const match = items.find((row) => row.id === input.id);
      if (!match) return yield* Effect.fail("Selection outside search results");
      if (!address) return { id: match.id, property: match.label };
      const data = yield* details(
        yield* get("belagenhetsadress/v4.2/" + encodeURIComponent(match.id), {
          includeData: "berorkrets",
        }),
      );
      const ref = data.features.filter(isPropertyFeature).find((row) => row.id === match.id)
        ?.properties.registerenhetsreferens;
      if (!ref) return yield* Effect.fail("Missing property");
      return {
        id: ref.objektidentitet,
        property: ref.beteckning,
        address: match.label,
      };
    },
    Effect.retry({ times: 1, while: (error) => error === "Registry token expired" }),
    Effect.timeout("12 seconds"),
  );
  return { apps: client.apps, production: client.production, lookup };
});
export type RegistryClient = Effect.Success<ReturnType<typeof makeRegistry>>;
