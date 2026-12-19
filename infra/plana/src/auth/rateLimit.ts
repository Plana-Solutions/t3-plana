import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { PLANA_AUTH_BASE_PATH } from "./planaAuth.ts";

export const PLANA_AUTH_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;
const JWKS_PATH = `${PLANA_AUTH_BASE_PATH}/jwks`;

export const authRateLimitKey = (
  request: HttpServerRequest.HttpServerRequest,
  pathname: string,
): string | null => {
  const method = request.method.toUpperCase();
  const isRead = method === "GET" || method === "HEAD";
  if (method === "OPTIONS") return null;
  if (isRead && (pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname) === JWKS_PATH) {
    return null;
  }
  const ip =
    request.headers["cf-connecting-ip"]?.trim() ||
    request.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
    "unknown";
  return `${isRead ? "read" : "write"}:${ip}`;
};

export const guardAuthRateLimit = Effect.fn("PlanaAuth.guardAuthRateLimit")(function* <E, R>(
  request: HttpServerRequest.HttpServerRequest,
  pathname: string,
  options: {
    readonly allow: (key: string) => Effect.Effect<boolean>;
    readonly onAllow: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>;
  },
) {
  const key = authRateLimitKey(request, pathname);
  if (key !== null && !(yield* options.allow(key))) {
    return HttpServerResponse.jsonUnsafe(
      { error: "Too many requests" },
      {
        status: 429,
        headers: {
          "retry-after": String(PLANA_AUTH_RATE_LIMIT.periodSeconds),
          "cache-control": "no-store",
        },
      },
    );
  }
  return yield* options.onAllow;
});
