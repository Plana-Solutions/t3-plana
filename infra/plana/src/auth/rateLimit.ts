import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { PLANA_AUTH_BASE_PATH } from "./planaAuth.ts";

/** Per client IP edge cap before BetterAuth touches D1. */
export const PLANA_AUTH_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;

const JWKS_PATH = `${PLANA_AUTH_BASE_PATH}/jwks`;

const normalizePathname = (pathname: string): string =>
  pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;

const readClientIp = (headers: HttpServerRequest.HttpServerRequest["headers"]): string => {
  const cfIp = headers["cf-connecting-ip"]?.trim();
  if (cfIp) return cfIp;
  const forwarded = headers["x-forwarded-for"]?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return "unknown";
};

/** Returns `null` for routes that should bypass edge rate limiting (preflights and JWKS). */
export const authRateLimitKey = (
  request: HttpServerRequest.HttpServerRequest,
  pathname: string,
): string | null => {
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") return null;
  if ((method === "GET" || method === "HEAD") && normalizePathname(pathname) === JWKS_PATH) {
    return null;
  }
  const bucket = method === "GET" || method === "HEAD" ? "read" : "write";
  return `${bucket}:${readClientIp(request.headers)}`;
};

/** Blocks `/api/plana-auth/*` bursts at the edge before BetterAuth queries or writes D1. */
export const guardAuthRateLimit = Effect.fn("PlanaAuth.guardAuthRateLimit")(function* <E, R>(
  request: HttpServerRequest.HttpServerRequest,
  pathname: string,
  options: {
    readonly allow: (key: string) => Effect.Effect<boolean>;
    readonly onAllow: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>;
  },
) {
  const key = authRateLimitKey(request, pathname);
  if (key !== null) {
    const allowed = yield* options.allow(key);
    if (!allowed) {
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
  }
  return yield* options.onAllow;
});
