import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import type { ProjectSlug } from "@t3tools/contracts/sandbox";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { hmacSign, hmacVerify } from "./sandboxBackup.ts";

export const PlanaProjectFiles = Cloudflare.R2.Bucket("PlanaProjectFiles", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

const orgPrefix = (orgId: string) => {
  if (!orgId.trim() || /[/\\]/.test(orgId) || orgId === "." || orgId === "..") {
    throw new Error("invalid organization id");
  }
  return `orgs/${orgId}/`;
};

export const orgProjectsPrefix = (orgId: string) => `${orgPrefix(orgId)}projects/`;

const filesRoot = (orgId: string, slug?: ProjectSlug) =>
  slug === undefined ? orgPrefix(orgId) : `${orgProjectsPrefix(orgId)}${slug}/`;

export const projectFilesPrefix = (orgId: string, slug?: ProjectSlug) =>
  `${filesRoot(orgId, slug)}files/`;

export const projectOutputsPrefix = (orgId: string, slug?: ProjectSlug) =>
  `${filesRoot(orgId, slug)}outputs/`;

const underPrefix = (prefix: string, relativePath: string) => {
  if (relativePath.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`not a relative file path: ${JSON.stringify(relativePath)}`);
  }
  return `${prefix}${relativePath}`;
};

export const projectFileKey = (
  orgId: string,
  slug: ProjectSlug | undefined,
  relativePath: string,
) => underPrefix(projectFilesPrefix(orgId, slug), relativePath);

export const projectOutputKey = (
  orgId: string,
  slug: ProjectSlug | undefined,
  relativePath: string,
) => underPrefix(projectOutputsPrefix(orgId, slug), relativePath);

export interface ProjectFilesIdentity {
  readonly environmentId: EnvironmentId;
  readonly orgId: string;
  readonly userId: string;
}

const TOKEN_DOMAIN = "project-files-v1:";
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

const tokenBody = (id: ProjectFilesIdentity) =>
  [id.environmentId, id.orgId, id.userId].map(Base64Url.encode).join(".");

export const signProjectFilesToken = Effect.fn("ProjectFiles.signToken")(function* (
  key: Redacted.Redacted<string>,
  identity: ProjectFilesIdentity,
) {
  const body = tokenBody(identity);
  return `${body}.${Hex.encode(yield* hmacSign(Redacted.value(key), `${TOKEN_DOMAIN}${body}`))}`;
});

export const verifyProjectFilesToken = Effect.fn("ProjectFiles.verifyToken")(function* (
  key: Redacted.Redacted<string>,
  token: string,
): Effect.fn.Return<ProjectFilesIdentity | undefined> {
  const parts = token.split(".");
  if (parts.length !== 4) return undefined;
  const [envPart, orgPart, userPart, tagPart] = parts as [string, string, string, string];
  const tag = Hex.decode(tagPart);
  const env = Base64Url.decodeString(envPart);
  const org = Base64Url.decodeString(orgPart);
  const user = Base64Url.decodeString(userPart);
  if (
    Result.isFailure(tag) ||
    Result.isFailure(env) ||
    Result.isFailure(org) ||
    Result.isFailure(user)
  ) {
    return undefined;
  }
  const envId = decodeEnvironmentId(env.success);
  if (Option.isNone(envId) || !org.success.trim() || !user.success.trim()) return undefined;
  const identity = { environmentId: envId.value, orgId: org.success, userId: user.success };
  const body = `${envPart}.${orgPart}.${userPart}`;
  if (tokenBody(identity) !== body) return undefined;
  return (yield* hmacVerify(Redacted.value(key), tag.success, `${TOKEN_DOMAIN}${body}`))
    ? identity
    : undefined;
});
