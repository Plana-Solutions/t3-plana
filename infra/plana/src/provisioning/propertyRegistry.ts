import * as Clock from "effect/Clock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const searchFields = {
  operation: Schema.Literal("lookup"),
  kind: Schema.Literals(["address", "property"]),
  query: Schema.Trimmed.check(Schema.isMinLength(3), Schema.isMaxLength(100)),
  id: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/i))),
};
const search = Schema.Struct(searchFields);
export interface RegistryClient {
  readonly apps: ReadonlySet<string>;
  readonly production: boolean;
  readonly id: Redacted.Redacted<string>;
  readonly secret: Redacted.Redacted<string>;
}
const token = Schema.decodeUnknownEffect(
  Schema.Struct({
    access_token: Schema.NonEmptyString,
    expires_in: Schema.Number,
  }),
);
const addresses = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      adress: Schema.NonEmptyString,
      objektidentitet: Schema.NonEmptyString,
    }),
  ),
);
const properties = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      beteckning: Schema.NonEmptyString,
      registerenhet: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
      registerenhetstyp: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);
const details = Schema.decodeUnknownEffect(
  Schema.Struct({
    features: Schema.Array(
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
    ),
  }),
);
const tokens = new WeakMap<RegistryClient, { value: string; until: number }>();
export const lookup = Effect.fn("Registry.lookup")(
  function* (client: RegistryClient, input: typeof search.Type) {
    const now = yield* Clock.currentTimeMillis;
    let cached = tokens.get(client);
    if (!cached || cached.until <= now) {
      const basic = btoa(Redacted.value(client.id) + ":" + Redacted.value(client.secret));
      const response = yield* HttpClientRequest.post(
        client.production
          ? "https://apimanager.lantmateriet.se/oauth2/token"
          : "https://apimanager-ver.lantmateriet.se/oauth2/token",
      ).pipe(
        HttpClientRequest.setHeader("authorization", "Basic " + basic),
        HttpClientRequest.bodyText(
          new URLSearchParams({
            grant_type: "client_credentials",
            scope: "belagenhetsadress_direkt_v42_read registerbeteckning_direkt_v5_read",
          }).toString(),
          "application/x-www-form-urlencoded",
        ),
        HttpClient.execute,
      );
      if (response.status !== 200) return yield* Effect.fail("Registry authorization failed");
      const grant = yield* token(yield* response.json);
      cached = { value: grant.access_token, until: now + (grant.expires_in - 60) * 1000 };
      tokens.set(client, cached);
    }
    const authorization = "Bearer " + cached.value;
    const get = Effect.fn("Registry.get")(function* (path: string, params: Record<string, string>) {
      const response = yield* HttpClientRequest.get(
        (client.production ? "https://api.lantmateriet.se" : "https://api-ver.lantmateriet.se") +
          "/distribution/produkter/" +
          path,
      ).pipe(
        HttpClientRequest.setUrlParams(params),
        HttpClientRequest.setHeaders({ authorization, accept: "application/json" }),
        HttpClient.execute,
      );
      if (response.status === 401) {
        tokens.delete(client);
        return yield* Effect.fail("Registry token expired" as const);
      }
      if (response.status !== 200) return yield* Effect.fail("Registry unavailable");
      return yield* response.json;
    });
    const scope = { maxHits: "10" };
    const address = input.kind === "address";
    const items = address
      ? (yield* addresses(
          yield* get("belagenhetsadress/v4.2/referens/fritext", {
            ...scope,
            adress: input.query.replace(/\s*,\s*/gu, " ").trim(),
          }),
        )).map((row) => ({ id: row.objektidentitet, label: row.adress }))
      : (yield* properties(
          yield* get("registerbeteckning/v5/referens/fritext", {
            ...scope,
            beteckning: input.query,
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
    const ref = data.features.find((row) => row.id === match.id)?.properties.registerenhetsreferens;
    if (!ref) return yield* Effect.fail("Missing property");
    return {
      id: ref.objektidentitet,
      property: ref.beteckning,
      address: match.label,
    };
  },
  Effect.retry({ times: 1, while: (error) => error === "Registry token expired" }),
  Effect.timeout("12 seconds"),
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
);
