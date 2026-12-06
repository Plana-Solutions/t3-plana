import type { ServerSettings } from "@t3tools/contracts";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpClient, HttpClientRequest } from "effect/http";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as SseDecode from "./SseDecode.ts";

export interface McpEndpointConfig {
  readonly mcpUrl: string;
  readonly hostLabel: string;
  readonly token: string;
}

export const WorkspaceMcpRequestReason = Schema.Literals([
  "secret-unresolved",
  "transport",
  "http-status",
  "session-expired",
  "invalid-response",
  "rpc-error",
  "invalid-document",
]);
export type WorkspaceMcpRequestReason = typeof WorkspaceMcpRequestReason.Type;

export class WorkspaceMcpRequestError extends Schema.TaggedError<WorkspaceMcpRequestError>()(
  "WorkspaceMcpRequestError",
  {
    operation: Schema.String,
    reason: WorkspaceMcpRequestReason,
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "secret-unresolved":
        return "Workspace MCP token secret could not be resolved.";
      case "transport":
        return `Workspace MCP request failed during ${this.operation}.`;
      case "http-status":
        return `Workspace MCP HTTP ${this.status ?? "error"} on ${this.operation}.`;
      case "session-expired":
        return `Workspace MCP session expired during ${this.operation}.`;
      case "invalid-response":
        return `Invalid response from Workspace MCP ${this.operation}.`;
      case "rpc-error":
        return `Workspace MCP ${this.operation} returned an error.`;
      case "invalid-document":
        return `Workspace MCP document for ${this.operation} is missing, empty, or exceeds size limit.`;
    }
  }
}

class WorkspaceMcpSessionExpiredError extends Schema.TaggedError<WorkspaceMcpSessionExpiredError>()(
  "WorkspaceMcpSessionExpiredError",
  {
    operation: Schema.String,
  },
) {}

const isSessionExpiredError = Schema.is(WorkspaceMcpSessionExpiredError);

export class WorkspaceMcpClient extends Context.Service<
  WorkspaceMcpClient,
  {
    readonly request: (
      cfg: McpEndpointConfig,
      method: string,
      params: Record<string, unknown>,
    ) => Effect.Effect<Record<string, unknown>, WorkspaceMcpRequestError>;
    readonly ensureSession: (
      cfg: McpEndpointConfig,
    ) => Effect.Effect<string | null, WorkspaceMcpRequestError>;
    readonly clearSession: Effect.Effect<void>;
  }
>()("t3/mcpApps/WorkspaceMcpClient") {}

interface CachedMcpSession {
  readonly mcpUrl: string;
  readonly token: string;
  readonly sessionId: string | null;
}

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
export const resolveEndpointConfig = Effect.fn("WorkspaceMcpClient.resolveEndpointConfig")(
  function* (
    secretResolver: SecretResolver.SecretResolver["Service"],
    envToken: Option.Option<Redacted.Redacted<string>>,
    settings: ServerSettings["workspaceMcp"],
  ): Effect.fn.Return<McpEndpointConfig | null, WorkspaceMcpRequestError> {
    const endpoint = parseWorkspaceMcpUrl(settings.url);
    if (endpoint === null) return null;
    const settingsToken = yield* requireSettingsSecret(secretResolver, settings.token).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceMcpRequestError({
            operation: "resolve-endpoint",
            reason: "secret-unresolved",
            cause,
          }),
      ),
    );
    const token =
      settingsToken.trim() ||
      Option.match(envToken, {
        onNone: () => "",
        onSome: (value) => Redacted.value(value).trim(),
      });
    return { ...endpoint, token };
  },
);

const isJsonRpcReply = (
  value: unknown,
): value is Record<string, unknown> & ({ result: unknown } | { error: unknown }) =>
  Predicate.isObject(value) && ("result" in value || "error" in value);

const parseJsonRpcResponse = Effect.fn("WorkspaceMcpClient.parseJsonRpcResponse")(function* (
  text: string,
  contentType: string,
  method: string,
  requestId: number,
) {
  if (contentType.includes("text/event-stream")) {
    const events = yield* SseDecode.parseSseText(text).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceMcpRequestError({
            operation: method,
            reason: "invalid-response",
            cause,
          }),
      ),
    );
    let fallbackReply: Record<string, unknown> | undefined;
    for (const event of events) {
      const data = event.data.trim();
      if (data === "") continue;
      const decoded = yield* decodeUnknownJson(data).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceMcpRequestError({
              operation: method,
              reason: "invalid-response",
              cause,
            }),
        ),
      );
      if (!isJsonRpcReply(decoded)) continue;
      if (decoded.id === requestId) return decoded;
      fallbackReply ??= decoded;
    }
    if (fallbackReply !== undefined) return fallbackReply;
    return yield* new WorkspaceMcpRequestError({
      operation: method,
      reason: "invalid-response",
    });
  }

  const decoded = yield* decodeUnknownJson(text).pipe(
    Effect.mapError(
      (cause) =>
        new WorkspaceMcpRequestError({
          operation: method,
          reason: "invalid-response",
          cause,
        }),
    ),
  );
  if (!Predicate.isObject(decoded)) {
    return yield* new WorkspaceMcpRequestError({
      operation: method,
      reason: "invalid-response",
    });
  }
  return decoded as Record<string, unknown>;
});

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const sessionRef = yield* SynchronizedRef.make<CachedMcpSession | null>(null);
  const rpcSeqRef = yield* Ref.make(1);

  const postMcp = Effect.fn("WorkspaceMcpClient.postMcp")(function* (
    cfg: McpEndpointConfig,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | null,
  ): Effect.fn.Return<
    { readonly sessionId: string | null; readonly json: Record<string, unknown> },
    WorkspaceMcpRequestError | WorkspaceMcpSessionExpiredError
  > {
    const requestId = yield* Ref.getAndUpdate(rpcSeqRef, (n) => n + 1);
    let req = HttpClientRequest.post(cfg.mcpUrl).pipe(
      HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
      HttpClientRequest.bodyJsonUnsafe({
        jsonrpc: "2.0",
        id: requestId,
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
            operation: method,
            reason: "transport",
            cause,
          }),
      ),
    );
    const text = yield* res.text.pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceMcpRequestError({
            operation: method,
            reason: "transport",
            cause,
          }),
      ),
    );
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 404 && sessionId !== null) {
        return yield* new WorkspaceMcpSessionExpiredError({ operation: method });
      }
      return yield* new WorkspaceMcpRequestError({
        operation: method,
        reason: "http-status",
        status: res.status,
      });
    }
    const nextSid = res.headers["mcp-session-id"] ?? sessionId;
    const contentType = res.headers["content-type"] ?? "";
    const json = yield* parseJsonRpcResponse(text, contentType, method, requestId);
    return { sessionId: nextSid, json };
  });

  const ensureSession = Effect.fn("WorkspaceMcpClient.ensureSession")(function* (
    cfg: McpEndpointConfig,
  ) {
    return yield* SynchronizedRef.modifyEffect(sessionRef, (current) => {
      if (
        current !== null &&
        current.mcpUrl === cfg.mcpUrl &&
        current.token === cfg.token &&
        current.sessionId !== null
      ) {
        return Effect.succeed([current.sessionId, current] as const);
      }
      return postMcp(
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
      ).pipe(
        Effect.catchTags({
          WorkspaceMcpSessionExpiredError: (err) =>
            Effect.fail(
              new WorkspaceMcpRequestError({
                operation: err.operation,
                reason: "session-expired",
                status: 404,
              }),
            ),
        }),
        Effect.flatMap((init) => {
          if (init.json.error) {
            return Effect.fail(
              new WorkspaceMcpRequestError({
                operation: "initialize",
                reason: "rpc-error",
                cause: init.json.error,
              }),
            );
          }
          const next: CachedMcpSession = {
            mcpUrl: cfg.mcpUrl,
            token: cfg.token,
            sessionId: init.sessionId,
          };
          return Effect.succeed([init.sessionId, next] as const);
        }),
      );
    });
  });

  const request = Effect.fn("WorkspaceMcpClient.request")(function* (
    cfg: McpEndpointConfig,
    method: string,
    params: Record<string, unknown>,
  ) {
    const attempt = Effect.gen(function* () {
      const sid = yield* ensureSession(cfg);
      return yield* postMcp(cfg, method, params, sid).pipe(
        Effect.tapError((err) =>
          isSessionExpiredError(err)
            ? SynchronizedRef.update(sessionRef, (current) =>
                current !== null && current.mcpUrl === cfg.mcpUrl && current.sessionId === sid
                  ? null
                  : current,
              )
            : Effect.void,
        ),
      );
    });
    // Only a request the server never ran is safe to repeat, so a tool call never runs twice.
    const { json } = yield* attempt.pipe(
      Effect.retry({
        times: 1,
        while: isSessionExpiredError,
      }),
      Effect.catchTags({
        WorkspaceMcpSessionExpiredError: (err) =>
          Effect.fail(
            new WorkspaceMcpRequestError({
              operation: err.operation,
              reason: "session-expired",
              status: 404,
            }),
          ),
      }),
    );
    if (json.error) {
      return yield* new WorkspaceMcpRequestError({
        operation: method,
        reason: "rpc-error",
        cause: json.error,
      });
    }
    return (json.result as Record<string, unknown>) ?? {};
  });

  return WorkspaceMcpClient.of({
    request,
    ensureSession,
    clearSession: SynchronizedRef.set(sessionRef, null),
  });
});

export const layer = Layer.effect(WorkspaceMcpClient, make);
