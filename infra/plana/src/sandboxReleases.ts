import * as Cloudflare from "@alchemy.run/cloudflare";
import { sandboxReleasePath } from "@t3tools/contracts/sandbox";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import { verifyProjectFilesToken } from "./projectFiles.ts";
import { isDurableStage, isEphemeralPreviewStage } from "./stagePolicy.ts";

export const bucket = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  return yield* Cloudflare.R2.Bucket("PlanaSandboxReleases", {
    jurisdiction: "eu",
    ...(isEphemeralPreviewStage(stage) ? { forceDestroy: true } : {}),
  }).pipe(RemovalPolicy.retain(isDurableStage(stage)));
});

export const serve = Effect.fn("SandboxReleases.serve")(
  function* (
    request: HttpServerRequest.HttpServerRequest,
    pathname: string,
    key: Redacted.Redacted<string>,
    role: (owner: { orgId: string; userId: string }) => Effect.Effect<string | null>,
    releases: Pick<Cloudflare.R2.ReadBucketClient, "get">,
  ) {
    const name = pathname.slice(sandboxReleasePath.length + 1);
    if (
      request.method !== "GET" ||
      (name !== "latest-linux.yml" &&
        !/^v(\d+\.\d+\.\d+-plana\.\d{1,16})\/(?:SHA256SUMS|t3-\1-linux-x64\.tar\.gz)$/.test(name))
    ) {
      return Response.empty({ status: 404 });
    }
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    const owner = token ? yield* verifyProjectFilesToken(key, token) : undefined;
    if (!owner || !(yield* role(owner))) return Response.empty({ status: 403 });
    const object = yield* releases.get(name);
    if (!object) return Response.empty({ status: 404 });
    return Response.stream(object.body, {
      contentLength: object.size,
      headers: { "cache-control": "private, no-store" },
    });
  },
  Effect.orElseSucceed(() => Response.empty({ status: 503 })),
);
