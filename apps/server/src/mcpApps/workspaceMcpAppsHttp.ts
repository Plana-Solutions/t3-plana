/**
 * Thin HTTP bridge for Workspace MCP Apps (`/api/workspace-mcp-apps/*`).
 * Delegates all discovery, SSE subscription, HTML hardening, and tool dispatch to `WorkspaceMcpApps`.
 */
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentAuthInvalidError,
  type EnvironmentInternalError,
  type EnvironmentScopeRequiredError,
  WorkspaceMcpError,
  WorkspaceMcpEvent,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WorkspaceMcpApps from "./WorkspaceMcpApps.ts";
import { UI_DOCUMENT_SANDBOX, WORKSPACE_MCP_UI_PATH } from "./WorkspaceMcpApps.ts";

const NO_STORE = { "cache-control": "no-store" };
const IMMUTABLE = "private, max-age=31536000, immutable";
const MAX_CALL_TOOL_BODY_BYTES = 1024 * 1024;

const encodeWorkspaceMcpEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(WorkspaceMcpEvent)),
);

const CallToolBodySchema = Schema.Struct({
  slug: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  arguments: Schema.optional(Schema.Unknown),
  workspace: Schema.optional(Schema.String),
});
const decodeCallToolBody = HttpServerRequest.schemaBodyJson(CallToolBodySchema);

const authenticateRawRouteWithScope =
  /* HTTP router already owns the request span; keep auth verification inside it. */
  Effect.fnUntraced(function* (scope: AuthEnvironmentScope, allowMediaTicket = false) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const hasMediaTicket =
      allowMediaTicket &&
      Option.exists(requestUrl(request), (url) => {
        const ticket = url.searchParams.get("wsTicket");
        return ticket !== null && ticket.trim().length > 0;
      });
    const session = yield* (
      hasMediaTicket
        ? serverAuth.authenticateWebSocketUpgrade(request, "media")
        : serverAuth.authenticateHttpRequest(request)
    ).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(
          EnvironmentAuth.serverAuthCredentialReason(error),
          EnvironmentAuth.serverAuthDpopFailureReason(error),
        ),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
  });

type RawRouteAuthError =
  | EnvironmentAuthInvalidError
  | EnvironmentInternalError
  | EnvironmentScopeRequiredError;

const withAuthResponses = <E, R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E | RawRouteAuthError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  );

const mapWorkspaceErrorResponse = (
  error: WorkspaceMcpError,
  unknownAppStatus: 403 | 404,
): HttpServerResponse.HttpServerResponse => {
  const status =
    error.reason === "not-configured"
      ? 404
      : error.reason === "unknown-app"
        ? unknownAppStatus
        : error.reason === "workspace-mismatch"
          ? 409
          : error.reason === "invalid-input"
            ? 400
            : 502;
  return HttpServerResponse.jsonUnsafe({ error: error.message }, { status, headers: NO_STORE });
};

const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const workspaceMcpApps = yield* WorkspaceMcpApps.WorkspaceMcpApps;

    yield* router.add(
      "GET",
      "/api/workspace-mcp-apps/pages",
      withAuthResponses(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
          const payload = yield* workspaceMcpApps.listPages({
            refresh: params.get("refresh") === "1",
          });
          return HttpServerResponse.jsonUnsafe(payload, { headers: NO_STORE });
        }),
      ),
    );

    yield* router.add(
      "GET",
      WORKSPACE_MCP_UI_PATH,
      withAuthResponses(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope, true);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
          const doc = yield* workspaceMcpApps.readUiDocument({
            slug: params.get("slug") ?? "",
            workspace: params.get("w"),
            version: params.get("v"),
            revision: params.get("r"),
          });
          return HttpServerResponse.text(doc.html, {
            contentType: "text/html; charset=utf-8",
            headers: {
              "cache-control": doc.immutable ? IMMUTABLE : "no-store",
              "content-security-policy": UI_DOCUMENT_SANDBOX,
              "x-content-type-options": "nosniff",
            },
          });
        }).pipe(
          Effect.catchTags({
            WorkspaceMcpError: (error) => Effect.succeed(mapWorkspaceErrorResponse(error, 404)),
          }),
        ),
      ),
    );

    yield* router.add(
      "POST",
      "/api/workspace-mcp-apps/call-tool",
      withAuthResponses(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const body = yield* decodeCallToolBody.pipe(
            Effect.mapError(() => new WorkspaceMcpError({ reason: "invalid-input" })),
          );
          const slug = body.slug?.trim() ?? "";
          const name = body.name?.trim() ?? "";
          const toolArgs = Predicate.isObject(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : {};
          if (!slug || !name) {
            return yield* new WorkspaceMcpError({ reason: "invalid-input" });
          }
          const outcome = yield* workspaceMcpApps.callTool({
            slug,
            name,
            arguments: toolArgs,
            workspace: body.workspace ?? "",
          });
          return HttpServerResponse.jsonUnsafe(outcome, { headers: NO_STORE });
        }).pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(MAX_CALL_TOOL_BODY_BYTES),
          ),
          Effect.catchTags({
            WorkspaceMcpError: (error) => Effect.succeed(mapWorkspaceErrorResponse(error, 403)),
          }),
        ),
      ),
    );

    yield* router.add(
      "GET",
      "/api/workspace-mcp-apps/events",
      withAuthResponses(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          return eventStreamResponse(workspaceMcpApps.subscribeEvents, encodeWorkspaceMcpEvent);
        }),
      ),
    );
  }),
);

export const layer = routes;
