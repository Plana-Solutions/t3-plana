import { isTemporaryPlanaUpload } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Request from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import { primaryRole } from "@t3tools/shared/planaRoles";
import type { PolicyHttpAuthConfig } from "./http.ts";
import { projectFileKey } from "./projectFiles.ts";
import { authenticateFileRequest, envelope } from "./provisioning/appFiles.ts";
import { hmacSign, hmacVerify } from "./sandboxBackup.ts";

const denied = Response.empty({ status: 403 });
const domain = "plana-app-upload-v1:";
const Grant = Schema.fromJsonString(
  Schema.Struct({
    orgId: Schema.NonEmptyString,
    userId: Schema.NonEmptyString,
    app: Schema.NonEmptyString,
    fileKey: Schema.NonEmptyString,
    path: Schema.NonEmptyString,
    size: Schema.Int,
    expires: Schema.Int,
  }),
);
const decode = Schema.decodeUnknownOption(Grant);
const encode = Schema.encodeEffect(Grant);
export function originalKey(orgId: string, path: string) {
  if (isTemporaryPlanaUpload(path)) return;
  if (path.split("/").some((part) => !part || part.startsWith(".")) || /[\\\p{Cc}]/u.test(path))
    return;
  const key = projectFileKey(orgId, undefined, path);
  return new TextEncoder().encode(key).length <= 1024 ? key : undefined;
}

export const authorizeApp = (auth: PolicyHttpAuthConfig) =>
  HttpRouter.add(
    "PUT",
    "/v1/app-authorizations",
    Effect.gen(function* () {
      const request = yield* Request.HttpServerRequest;
      const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
      const files = auth.projectFiles;
      if (!token || !files?.executorFor || !files.upload || !auth.resolveUserOrgRole) return denied;
      const claims = yield* auth.verifyPlanaToken(token);
      const { orgId, userId } = claims;
      if (
        !orgId ||
        claims.orgRole === null ||
        !primaryRole(yield* auth.resolveUserOrgRole({ orgId, userId }))
      )
        return denied;
      const executor = yield* files.executorFor(orgId);
      if (!executor?.fileKey) return denied;
      const { message, signature } = yield* envelope(
        yield* request.json.pipe(
          Effect.provideService(Request.MaxBodySize, ByteSize.kibibytes(16)),
        ),
      );
      const now = yield* Clock.currentTimeMillis;
      const intent = yield* authenticateFileRequest(
        message,
        signature,
        executor.app,
        executor.fileKey,
        now,
      );
      if (intent.operation !== "upload" || intent.name.includes("/")) return denied;
      const path = (intent.folder + "/" + intent.name).normalize("NFC");
      if (!originalKey(orgId, path)) return Response.empty({ status: 400 });
      const body = Base64Url.encode(
        yield* encode({
          orgId,
          userId,
          app: executor.app,
          fileKey: executor.fileKey,
          path,
          size: intent.size,
          expires: now + 60_000,
        }),
      );
      const tag = yield* hmacSign(Redacted.value(files.tokenKey), domain + body);
      return Response.jsonUnsafe(
        { grant: body + "." + Base64Url.encode(tag) },
        { headers: { "cache-control": "no-store" } },
      );
    }).pipe(Effect.orElseSucceed(() => denied)),
  );

export const uploadFromApp = (auth: PolicyHttpAuthConfig) =>
  HttpRouter.add(
    "PUT",
    "/v1/app-uploads",
    Effect.gen(function* () {
      const request = yield* Request.HttpServerRequest;
      const files = auth.projectFiles;
      const match = request.headers.authorization?.match(/^Bearer ([\w-]{1,8192})\.([\w-]{43})$/);
      if (!files?.executorFor || !files.upload || !auth.resolveUserOrgRole || !match) return denied;
      const signature = Base64Url.decode(match[2]!);
      const body = Base64Url.decodeString(match[1]!);
      if (
        Result.isFailure(signature) ||
        Result.isFailure(body) ||
        !(yield* hmacVerify(Redacted.value(files.tokenKey), signature.success, domain + match[1]))
      )
        return denied;
      const grant = decode(body.success);
      if (grant._tag === "None") return denied;
      const { orgId, userId, app, fileKey, path, size, expires } = grant.value;
      if (
        (yield* Clock.currentTimeMillis) >= expires ||
        !primaryRole(yield* auth.resolveUserOrgRole({ orgId, userId }))
      )
        return denied;
      const executor = yield* files.executorFor(orgId);
      if (executor?.app !== app || executor.fileKey !== fileKey) return denied;
      const key = originalKey(orgId, path);
      if (!key || !(request.source instanceof globalThis.Request)) return denied;
      if (request.headers["content-length"] !== String(size))
        return Response.empty({ status: 400 });
      return Response.empty({ status: yield* files.upload(orgId, key, request.source.body) });
    }).pipe(Effect.orElseSucceed(() => denied)),
  );
