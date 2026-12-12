import * as NodeCrypto from "node:crypto";
import {
  GuestShareCreateError,
  GuestShareId,
  isOrganizationShare,
  type GuestShareCreateInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { timingSafeEqualBase64Url } from "../auth/utils.ts";

export const membershipError = new GuestShareCreateError({ reason: "membership" });
export const make = Effect.gen(function* () {
  const url = yield* Config.option(Config.String("PLANA_PROJECT_FILES_URL")).pipe(Effect.orDie);
  const token = yield* Config.option(Config.Redacted("PLANA_PROJECT_FILES_TOKEN")).pipe(
    Effect.orDie,
  );
  if (Option.isNone(url) || Option.isNone(token)) return undefined;
  const secret = Redacted.value(token.value);
  const endpoint = new URL("/v1/internal/share-chat", url.value);
  if (endpoint.protocol !== "https:") return undefined;
  return {
    remove: Effect.fn("PlanaShare.remove")(function* (id: GuestShareId) {
      const response = yield* HttpClientRequest.delete(endpoint).pipe(
        HttpClientRequest.setUrlParam("share", id),
        HttpClientRequest.bearerToken(secret),
        HttpClient.execute,
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError(() => membershipError),
      );
      if (response.status !== 204) return yield* membershipError;
    }),
    register: Effect.fn("PlanaShare.register")(function* (input: {
      readonly shareId: GuestShareId;
      readonly host: string;
      readonly title: string;
      readonly colleagues: NonNullable<GuestShareCreateInput["colleagues"]>;
    }) {
      const response = yield* HttpClientRequest.post(endpoint).pipe(
        HttpClientRequest.bearerToken(secret),
        HttpClientRequest.bodyJsonUnsafe(input),
        HttpClient.execute,
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError(() => membershipError),
      );
      if (response.status !== 204) return yield* membershipError;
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
      const mac = NodeCrypto.createHmac("sha256", secret)
        .update(token.slice(0, token.lastIndexOf(":")))
        .digest("base64url");
      if (!timingSafeEqualBase64Url(mac, Buffer.from(signature, "hex").toString("base64url")))
        return undefined;
      return { shareId: GuestShareId.make(id), author };
    }),
  };
});
