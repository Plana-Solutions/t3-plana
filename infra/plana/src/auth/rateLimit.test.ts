import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { PLANA_AUTH_RATE_LIMIT, authRateLimitKey, guardAuthRateLimit } from "./rateLimit.ts";

const makeRequest = (url: string, init?: RequestInit) =>
  HttpServerRequest.fromWeb(new Request(url, init));

it.effect("keys auth rate limits by read/write bucket and client IP", () =>
  Effect.sync(() => {
    assert.equal(
      authRateLimitKey(
        makeRequest("https://dashboard.plana.test/api/plana-auth/sign-in/email", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.10", "x-forwarded-for": "203.0.113.1" },
        }),
        "/api/plana-auth/sign-in/email",
      ),
      "write:198.51.100.10",
    );
    assert.equal(
      authRateLimitKey(
        makeRequest("https://dashboard.plana.test/api/plana-auth/get-session", {
          method: "GET",
          headers: { "x-forwarded-for": "203.0.113.2, 10.0.0.1" },
        }),
        "/api/plana-auth/get-session",
      ),
      "read:203.0.113.2",
    );
    assert.equal(
      authRateLimitKey(
        makeRequest("https://dashboard.plana.test/api/plana-auth/token", { method: "GET" }),
        "/api/plana-auth/token",
      ),
      "read:unknown",
    );
  }),
);

it.effect("bypasses rate limiting for CORS preflights and JWKS fetches", () =>
  Effect.gen(function* () {
    let limiterCalls = 0;
    const allow = () =>
      Effect.sync(() => {
        limiterCalls += 1;
        return false;
      });
    const ok = HttpServerResponse.text("ok");

    const preflight = yield* guardAuthRateLimit(
      makeRequest("https://dashboard.plana.test/api/plana-auth/sign-in/email", {
        method: "OPTIONS",
      }),
      "/api/plana-auth/sign-in/email",
      { allow, onAllow: Effect.succeed(ok) },
    );
    const jwks = yield* guardAuthRateLimit(
      makeRequest("https://dashboard.plana.test/api/plana-auth/jwks", { method: "GET" }),
      "/api/plana-auth/jwks/",
      { allow, onAllow: Effect.succeed(ok) },
    );

    assert.equal(preflight.status, 200);
    assert.equal(jwks.status, 200);
    assert.equal(limiterCalls, 0);
  }),
);

it.effect("returns 429 without calling BetterAuth when the edge rate limiter rejects", () =>
  Effect.gen(function* () {
    const seenKeys: string[] = [];
    let authCalled = false;

    const blocked = yield* guardAuthRateLimit(
      makeRequest("https://dashboard.plana.test/api/plana-auth/sign-in/email", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.42" },
      }),
      "/api/plana-auth/sign-in/email",
      {
        allow: (key) =>
          Effect.sync(() => {
            seenKeys.push(key);
            return false;
          }),
        onAllow: Effect.sync(() => {
          authCalled = true;
          return HttpServerResponse.text("ok");
        }),
      },
    );

    assert.deepEqual(seenKeys, ["write:198.51.100.42"]);
    assert.isFalse(authCalled);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers["retry-after"], String(PLANA_AUTH_RATE_LIMIT.periodSeconds));
    assert.equal(blocked.headers["cache-control"], "no-store");
  }),
);
