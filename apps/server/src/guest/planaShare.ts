import {
  GUEST_SHARE_PARAM,
  GuestShareCreateError,
  GuestShareId,
  isOrganizationShare,
  type GuestShareCreateInput,
} from "@t3tools/contracts";
import { shareChatPath } from "@t3tools/contracts/sandbox";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Mac from "effect/crypto/Mac";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";

export const membershipError = new GuestShareCreateError({ reason: "membership" });
const configuration = Effect.gen(function* () {
  const url = yield* Config.option(Config.NonEmptyString("PLANA_PROJECT_FILES_URL"));
  const token = yield* Config.option(Config.Redacted("PLANA_PROJECT_FILES_TOKEN"));
  if (Option.isNone(url) || Option.isNone(token)) return undefined;
  const endpoint = URL.parse(shareChatPath, url.value);
  if (endpoint?.protocol !== "https:" || !Redacted.value(token.value)) return undefined;
  return { endpoint, token: token.value };
}).pipe(Effect.orDie);

export const configured = configuration.pipe(Effect.map((config) => config !== undefined));
const encoder = new TextEncoder();
const request = Effect.fn("PlanaShare.request")(function* (
  input: HttpClientRequest.HttpClientRequest,
  token: Redacted.Redacted<string>,
) {
  const response = yield* input.pipe(
    HttpClientRequest.bearerToken(Redacted.value(token)),
    HttpClient.execute,
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("10 seconds"),
    Effect.mapError(() => membershipError),
  );
  if (response.status !== 204) return yield* membershipError;
});
export const remove = Effect.fn("PlanaShare.remove")(function* (id: GuestShareId) {
  const config = yield* configuration;
  if (!config) return yield* membershipError;
  yield* request(
    HttpClientRequest.delete(config.endpoint).pipe(
      HttpClientRequest.setUrlParam(GUEST_SHARE_PARAM, id),
    ),
    config.token,
  );
});

export const make = Effect.gen(function* () {
  const config = yield* configuration;
  if (!config) return undefined;
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(config.token))).pipe(
    Effect.orDie,
  );
  return {
    register: Effect.fn("PlanaShare.register")(function* (input: {
      readonly shareId: GuestShareId;
      readonly host: string;
      readonly title: string;
      readonly colleagues: NonNullable<GuestShareCreateInput["colleagues"]>;
    }) {
      yield* request(
        HttpClientRequest.post(config.endpoint).pipe(HttpClientRequest.bodyJsonUnsafe(input)),
        config.token,
      );
    }),
    verify: Effect.fnUntraced(function* (token: string) {
      const [domain, id, ts, author, signature, ...extra] = token.split(":");
      if (
        domain !== "org-chat-v1" ||
        !id ||
        !isOrganizationShare(id) ||
        !ts ||
        !author ||
        !signature ||
        extra.length > 0 ||
        !/^[a-f0-9]{64}$/.test(signature)
      )
        return undefined;
      const age = (yield* Clock.currentTimeMillis) - Number(ts);
      if (!Number.isFinite(age) || age < -5000 || age > 30000) return undefined;
      const tag = Hex.decode(signature);
      if (Result.isFailure(tag)) return undefined;
      const payload = encoder.encode(token.slice(0, token.lastIndexOf(":")));
      if (!(yield* mac.verify(key, tag.success, payload).pipe(Effect.orDie))) return undefined;
      return { shareId: GuestShareId.make(id), author };
    }),
  };
});
