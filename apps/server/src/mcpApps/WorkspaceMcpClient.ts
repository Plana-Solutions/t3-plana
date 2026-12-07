import type { ServerSettings } from "@t3tools/contracts";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import { HttpClient, HttpClientRequest } from "effect/http";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";

export interface McpEndpointConfig {
  readonly mcpUrl: string;
  readonly hostLabel: string;
  readonly token: string;
}

export class WorkspaceMcpRequestError extends Schema.TaggedError<WorkspaceMcpRequestError>()(
  "WorkspaceMcpRequestError",
  {
    message: Schema.String,
    // Set when the server no longer knows the session the request carried.
    sessionExpired: Schema.optional(Schema.Boolean),
    status: Schema.optional(Schema.Number),
  },
) {}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The endpoint `url` names, or null when it is empty or not an http(s) URL. */
export function parseWorkspaceMcpUrl(rawUrl: string): Omit<McpEndpointConfig, "token"> | null {
  if (!URL.canParse(rawUrl)) return null;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const trimmed = rawUrl.replace(/\/+$/, "");
  return {
    mcpUrl: trimmed.endsWith("/mcp") ? trimmed : `${trimmed}/mcp`,
    hostLabel: parsed.host,
  };
}

/**
 * The endpoint the `workspaceMcp` setting names, or null when it names none. The token is the
 * setting's, else `envToken`. A named secret that cannot be read fails rather than falling back
 * to the environment token.
 */
export const resolveEndpointConfig = Effect.fn("WorkspaceMcpApps.resolveEndpointConfig")(function* (
  secretResolver: SecretResolver.SecretResolver["Service"],
  envToken: Option.Option<Redacted.Redacted<string>>,
  settings: ServerSettings["workspaceMcp"],
): Effect.fn.Return<McpEndpointConfig | null, WorkspaceMcpRequestError> {
  const endpoint = parseWorkspaceMcpUrl(settings.url);
  if (endpoint === null) return null;
  const settingsToken = yield* requireSettingsSecret(secretResolver, settings.token).pipe(
    Effect.mapError((error) => new WorkspaceMcpRequestError({ message: error.message })),
  );
  const token =
    settingsToken.trim() ||
    Option.match(envToken, {
      onNone: () => "",
      onSome: (value) => Redacted.value(value).trim(),
    });
  return { ...endpoint, token };
});

/**
 * The events in a server-sent text stream. A `retry` field only sets the reconnect delay, and an
 * MCP server may send one with its first event, so it is dropped: `Sse.decode` ends the stream
 * on it.
 */
export const decodeSseEvents = <E, R>(
  text: Stream.Stream<string, E, R>,
): Stream.Stream<Sse.Event, E | Sse.SseError, R> =>
  Stream.suspend(() => {
    let events: Array<Sse.Event> = [];
    const parser = Sse.makeParser((event) => {
      if (event._tag === "Event") events.push(event);
    });
    return text.pipe(
      Stream.mapEffect((chunk) => {
        const error = parser.feed(chunk);
        const parsed = events;
        events = [];
        return error === undefined ? Effect.succeed(parsed) : Effect.fail(error);
      }),
      Stream.flattenIterable,
    );
  });

const parseJsonRpcResponse = Effect.fn("WorkspaceMcpApps.parseJsonRpcResponse")(function* (
  text: string,
  contentType: string,
  method: string,
) {
  const decodeMessage = (payload: string) =>
    decodeUnknownJson(payload).pipe(
      Effect.mapError(
        () => new WorkspaceMcpRequestError({ message: `Invalid JSON from MCP ${method}` }),
      ),
    );
  const unexpected = new WorkspaceMcpRequestError({
    message: `Unexpected JSON-RPC response from MCP ${method}`,
  });
  if (!contentType.includes("text/event-stream")) {
    const decoded = yield* decodeMessage(text);
    if (!Predicate.isObject(decoded)) return yield* unexpected;
    return decoded as Record<string, unknown>;
  }
  // The blank line ends an event the server closed the reply on without ending it. An MCP
  // server may open with an event that has no data.
  const messages = yield* decodeSseEvents(Stream.make(text, "\n\n")).pipe(
    Stream.filter((event) => event.data !== ""),
    Stream.runCollect,
    Effect.mapError(
      () => new WorkspaceMcpRequestError({ message: `Invalid SSE response from MCP ${method}` }),
    ),
  );
  if (messages.length === 0) {
    return yield* new WorkspaceMcpRequestError({
      message: `Empty SSE response from MCP ${method}`,
    });
  }
  // The server may send its own requests and notifications ahead of the reply.
  for (const message of messages) {
    const decoded = yield* decodeMessage(message.data);
    if (Predicate.isObject(decoded) && decoded.method === undefined) {
      return decoded as Record<string, unknown>;
    }
  }
  return yield* unexpected;
});

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  let cachedSession: { mcpUrl: string; token: string; sessionId: string | null } | null = null;
  let rpcSeq = 1;
  const postMcp = Effect.fn("WorkspaceMcpApps.postMcp")(function* (
    cfg: McpEndpointConfig,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | null,
  ) {
    let req = HttpClientRequest.post(cfg.mcpUrl).pipe(
      HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
      HttpClientRequest.bodyJsonUnsafe({
        jsonrpc: "2.0",
        id: rpcSeq++,
        method,
        params,
      }),
    );
    if (cfg.token) {
      req = HttpClientRequest.setHeader(req, "authorization", `Bearer ${cfg.token}`);
    }
    if (sessionId) {
      req = HttpClientRequest.setHeader(req, "mcp-session-id", sessionId);
    }
    const res = yield* httpClient.execute(req).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceMcpRequestError({
            message: cause instanceof Error ? cause.message : `MCP request failed on ${method}`,
          }),
      ),
    );
    const text = yield* res.text.pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceMcpRequestError({
            message: cause instanceof Error ? cause.message : `Failed reading MCP ${method}`,
          }),
      ),
    );
    if (res.status < 200 || res.status >= 300) {
      return yield* new WorkspaceMcpRequestError({
        message: `MCP HTTP ${res.status} on ${method}`,
        status: res.status,
        sessionExpired: res.status === 404 && sessionId !== null,
      });
    }
    const nextSid = res.headers["mcp-session-id"] ?? sessionId;
    const contentType = res.headers["content-type"] ?? "";
    const json = yield* parseJsonRpcResponse(text, contentType, method);
    return { sessionId: nextSid, json };
  });

  const ensureMcpSession = Effect.fn("WorkspaceMcpApps.ensureMcpSession")(function* (
    cfg: McpEndpointConfig,
  ) {
    if (
      cachedSession &&
      cachedSession.mcpUrl === cfg.mcpUrl &&
      cachedSession.token === cfg.token &&
      cachedSession.sessionId !== null
    ) {
      return cachedSession.sessionId;
    }

    const init = yield* postMcp(
      cfg,
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {
          extensions: {
            [MCP_APP_EXTENSION_ID]: {
              mimeTypes: [MCP_APP_MIME_TYPE],
            },
          },
        },
        clientInfo: { name: "t3-workspace-mcp-apps", version: "0.1.0" },
      },
      null,
    );

    if (init.json.error) {
      const errObj = init.json.error as { message?: string };
      return yield* new WorkspaceMcpRequestError({
        message: `MCP initialize error: ${errObj.message ?? "unknown error"}`,
      });
    }

    cachedSession = {
      mcpUrl: cfg.mcpUrl,
      token: cfg.token,
      sessionId: init.sessionId,
    };
    return init.sessionId;
  });

  const mcpRequest = Effect.fn("WorkspaceMcpApps.mcpRequest")(function* (
    cfg: McpEndpointConfig,
    method: string,
    params: Record<string, unknown>,
    retry: boolean,
  ): Effect.fn.Return<Record<string, unknown>, WorkspaceMcpRequestError> {
    const attempt = Effect.gen(function* () {
      const sid = yield* ensureMcpSession(cfg);
      const { json } = yield* postMcp(cfg, method, params, sid);
      if (json.error) {
        const errObj = json.error as { message?: string };
        return yield* new WorkspaceMcpRequestError({
          message: errObj.message ?? "MCP request failed",
        });
      }
      return (json.result as Record<string, unknown>) ?? {};
    });
    // Only a request the server never ran is safe to repeat, so a tool call never runs twice.
    return yield* attempt.pipe(
      Effect.catch((err) => {
        if (!retry || err.sessionExpired !== true) return Effect.fail(err);
        cachedSession = null;
        return mcpRequest(cfg, method, params, false);
      }),
    );
  });

  return {
    request: (cfg: McpEndpointConfig, method: string, params: Record<string, unknown>) =>
      mcpRequest(cfg, method, params, true),
    ensureSession: ensureMcpSession,
    clearSession: () => {
      cachedSession = null;
    },
  };
});

export type WorkspaceMcpClient = Effect.Success<typeof make>;
