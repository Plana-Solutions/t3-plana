import type * as Cloudflare from "@alchemy.run/cloudflare";
import {
  GUEST_ACCESS_MESSAGES,
  GUEST_BAD_REQUEST,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  guestAccessStatus,
  GuestAccessReason,
  isOrganizationShare,
  isProviderSendTurnSupportedImageMimeType,
  OrganizationShareId,
  PLANA_SHARED_CHATS,
  PlanaChatRecipients,
} from "@t3tools/contracts";
import { shareChatPath } from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import { sha256 } from "alchemy/Util/sha256";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  managedEndpointDigestInput,
  managedEndpointHostname,
} from "../../relay/src/deploymentConfig.ts";
import type { SendAccountEvent } from "./auth/accountWebhook.ts";
import type { PlanaAuthInstance } from "./auth/planaAuth.ts";
import {
  signProjectFilesToken,
  verifyProjectFilesToken,
  type ProjectFilesIdentity,
} from "./projectFiles.ts";
import { hmacSign } from "./sandboxBackup.ts";

const Registration = Schema.Struct({
  shareId: OrganizationShareId,
  host: Schema.String,
  title: Schema.String.check(Schema.isMaxLength(512)),
  colleagues: PlanaChatRecipients,
});
const encodeColleagues = Schema.encodeEffect(Schema.fromJsonString(PlanaChatRecipients));
const denied = HttpServerResponse.empty({ status: 403 });
const noStore = { "cache-control": "private, no-store, no-transform" };
const decodeGuestError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: GuestAccessReason })),
);
const allowed = new Set([
  "session",
  "messages",
  "stream",
  "item",
  "history",
  "attachment",
  "media",
  "render",
]);

// CROSS JOIN keeps the lookup on the supplied emails and member.userId even without
// SQLite statistics. IN collapses duplicates, so only a complete, distinct list can match.
export const registerChatSql = `WITH emails AS (SELECT value FROM json_each(?)),
recipients AS MATERIALIZED (
  SELECT o.id AS owner, v.id AS viewer FROM member o
  CROSS JOIN user u CROSS JOIN member v
  WHERE o.organizationId=? AND o.userId=? AND u.email IN (SELECT value FROM emails)
    AND v.userId=u.id AND v.organizationId=o.organizationId AND v.id<>o.id
)
INSERT INTO plana_chat_access(share_id,environment_id,owner_member,viewer_member,title)
SELECT ?,?,owner,viewer,? FROM recipients
WHERE (SELECT count(*) FROM recipients)=(SELECT count(*) FROM emails)`;

// Both membership ids are pinned. A removed viewer or owner immediately disappears from this join.
const access = ` FROM plana_chat_access a
  JOIN member v ON a.viewer_member=v.id
  JOIN member o ON a.owner_member=o.id AND o.organizationId=v.organizationId
  JOIN user u ON u.id=o.userId
  WHERE v.userId=?`;

export const sharedChats = (config: {
  auth: PlanaAuthInstance;
  sendAccountEvent: SendAccountEvent;
  db: Cloudflare.D1.QueryDatabaseClient;
  key: Redacted.Redacted<string>;
  stage: string;
  zone: string;
  origin: string;
}) => {
  const { db, key, auth, stage, zone, origin } = config;
  // Never send a colleague's request to a URL supplied by a sandbox.
  const endpoint = Effect.fn("SharedChats.endpoint")(function* ({
    environmentId,
    userId,
  }: ProjectFilesIdentity) {
    const hash = yield* sha256(managedEndpointDigestInput(stage, userId, environmentId));
    return managedEndpointHostname(stage, zone, hash);
  });

  const register = Effect.fn("SharedChats.register")(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (!token) return denied;
    const owner = yield* verifyProjectFilesToken(key, token);
    if (!owner) return denied;
    if (request.method === "DELETE") {
      const id = new URL(request.url, origin).searchParams.get(GUEST_SHARE_PARAM);
      if (!id || !isOrganizationShare(id)) return denied;
      yield* db
        .prepare(
          `DELETE FROM plana_chat_access WHERE share_id=? AND environment_id=?
         AND owner_member IN (SELECT id FROM member WHERE userId=? AND organizationId=?)`,
        )
        .bind(id, owner.environmentId, owner.userId, owner.orgId)
        .run();
      return HttpServerResponse.empty({ status: 204 });
    }
    if (request.method !== "POST") return denied;
    const body = yield* HttpServerRequest.schemaBodyJson(Registration).pipe(Effect.option);
    if (Option.isNone(body) || body.value.host !== (yield* endpoint(owner))) return denied;
    const { shareId, title, colleagues } = body.value;
    const result = yield* db
      .prepare(registerChatSql)
      .bind(
        yield* encodeColleagues(colleagues).pipe(Effect.orDie),
        owner.orgId,
        owner.userId,
        shareId,
        owner.environmentId,
        title,
      )
      .run();
    return result.meta.changes === colleagues.length
      ? HttpServerResponse.empty({ status: 204 })
      : denied;
  });

  const viewerRoute = Effect.fn("SharedChats.viewer")(function* (route?: string) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, origin);
    if (!(request.source instanceof Request)) return denied;
    const source = request.source;
    if (
      (request.method !== "GET" || source.headers.has("origin")) &&
      source.headers.get("origin") !== origin
    )
      return denied;
    const current = auth.getSession(source.headers).pipe(
      Effect.map((current) => current?.user),
      Effect.orElseSucceed(() => null),
    );
    const viewer = (yield* current)?.id;
    if (!viewer) return denied;
    const id = url.searchParams.get(GUEST_SHARE_PARAM);
    if (route === undefined) {
      if (request.method !== "GET") return denied;
      const rows = yield* db
        .prepare(
          "SELECT a.share_id AS shareId, a.title, u.email AS owner" +
            access +
            " ORDER BY a.rowid DESC",
        )
        .bind(viewer)
        .all();
      return HttpServerResponse.jsonUnsafe(rows.results, { headers: noStore });
    }
    if (!id || !allowed.has(route) || request.method !== (route === "messages" ? "POST" : "GET"))
      return denied;
    const lookup = db
      .prepare(
        "SELECT a.environment_id AS environmentId,o.userId,o.organizationId AS orgId" +
          access +
          " AND a.share_id=?",
      )
      .bind(viewer, id)
      .first<ProjectFilesIdentity>();
    const owner = yield* lookup;
    if (!owner || owner.environmentId !== sandboxEnvironmentIdForUser(owner.userId)) return denied;
    const wake = yield* config
      .sendAccountEvent({ type: "sandbox.wake", data: { id: owner.userId } })
      .pipe(Effect.result);
    if (wake._tag === "Failure") return HttpServerResponse.empty({ status: 503, headers: noStore });
    // The owner can revoke access while the relay waits. Mint a fresh proof only after readiness.
    const recheck = Effect.gen(function* () {
      const active = yield* current;
      if (active?.id !== viewer || !Equal.equals(yield* lookup, owner)) return null;
      return active;
    });
    const active = yield* recheck;
    if (!active) return denied;
    const host = yield* endpoint(owner);
    const token = yield* signProjectFilesToken(key, owner);
    const now = yield* Clock.currentTimeMillis;
    const claims = `org-chat-v1:${id}:${now}:${active.email}`;
    const proof = Hex.encode(yield* hmacSign(token, claims));
    const headers = new Headers({ "x-plana-guest": claims + ":" + proof });
    if (request.method === "POST")
      headers.set("content-type", request.headers["content-type"] ?? "");
    const target = `https://${host}${GUEST_ROUTE_PREFIX}/${route}${url.search}`;
    const upstream = yield* (
      request.method === "POST"
        ? HttpClientRequest.post(target, { body: HttpBody.raw(source.body) })
        : HttpClientRequest.get(target)
    ).pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClient.execute,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.orElseSucceed(() => null),
    );
    if (!upstream || (upstream.status >= 300 && upstream.status < 400))
      return HttpServerResponse.empty({ status: 503, headers: noStore });
    if (
      route === "messages" &&
      (upstream.status === 400 || upstream.status === 403 || upstream.status === 409)
    ) {
      // Only the reason crosses the sandbox boundary. The dashboard owns the text and headers.
      const error = yield* upstream.stream.pipe(
        Stream.decodeText(),
        Stream.runFoldEffect(
          () => "",
          (body, chunk) =>
            body.length + chunk.length <= 1024
              ? Effect.succeed(body + chunk)
              : Effect.fail("oversized"),
        ),
        Effect.timeout("5 seconds"),
        Effect.map(decodeGuestError),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(error)) {
        const { reason } = error.value;
        const malformed = upstream.status === 400 && reason === GUEST_BAD_REQUEST.reason;
        if (!malformed && guestAccessStatus(reason) !== upstream.status)
          return HttpServerResponse.empty({ status: upstream.status, headers: noStore });
        return HttpServerResponse.jsonUnsafe(
          malformed ? GUEST_BAD_REQUEST : { reason, message: GUEST_ACCESS_MESSAGES[reason] },
          {
            status: upstream.status,
            headers: {
              ...noStore,
              "x-content-type-options": "nosniff",
              "content-security-policy": "sandbox; default-src 'none'",
            },
          },
        );
      }
    }
    if (upstream.status !== 200)
      return HttpServerResponse.empty({ status: upstream.status, headers: noStore });
    // A sandbox cannot set dashboard cookies, redirect a user, or run scripts on the dashboard origin.
    const stream = route === "stream";
    const type = upstream.headers["content-type"]?.split(";")[0] ?? "";
    const contentType = stream
      ? "text/event-stream"
      : route === "render"
        ? "text/html"
        : route === "media" || route === "attachment"
          ? isProviderSendTurnSupportedImageMimeType(type)
            ? type
            : "application/octet-stream"
          : "application/json";
    const disposition = upstream.headers["content-disposition"];
    let body = upstream.stream;
    if (stream) {
      const ctx = yield* Effect.context<import("alchemy").RuntimeContext>();
      let checked = now;
      body = body.pipe(
        Stream.takeWhileEffect(() =>
          Effect.gen(function* () {
            const time = yield* Clock.currentTimeMillis;
            if (time - checked < 30000) return true;
            checked = time;
            return (yield* recheck) !== null;
          }).pipe(Effect.provideContext(ctx)),
        ),
      );
    }
    return HttpServerResponse.stream(body, {
      headers: {
        ...noStore,
        "content-type": contentType,
        "x-content-type-options": "nosniff",
        "content-security-policy":
          route === "render"
            ? "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:"
            : "sandbox; default-src 'none'",
        ...(disposition?.startsWith("attachment;") ? { "content-disposition": disposition } : {}),
      },
    });
  });

  return Layer.mergeAll(
    HttpRouter.add("*", shareChatPath, register()),
    HttpRouter.add("*", PLANA_SHARED_CHATS, viewerRoute()),
    HttpRouter.add(
      "*",
      `${PLANA_SHARED_CHATS}/*`,
      Effect.flatMap(HttpRouter.params, (params) => viewerRoute(params["*"] ?? "")),
    ),
  );
};
