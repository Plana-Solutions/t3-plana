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

/** Keep original folder names even when the customer hasn't sorted files into projects. */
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

/** `relativePath` uses `/` separators and stays inside its folder; `..` and empty segments throw. */
const underPrefix = (prefix: string, relativePath: string) => {
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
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
  /** The sandbox owner; the policy Worker re-checks their org membership on every request. */
  readonly userId: string;
}

const TOKEN_DOMAIN = "project-files-v1:";
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

const tokenBody = (identity: ProjectFilesIdentity) =>
  [identity.environmentId, identity.orgId, identity.userId]
    .map((part) => Base64Url.encode(part))
    .join(".");

/**
 * Names the sandbox, its org, and its owner:
 * `<b64url environmentId>.<b64url orgId>.<b64url userId>.<HMAC>`. Deterministic, like the backup token.
 */
export const signProjectFilesToken = Effect.fn("ProjectFiles.signToken")(function* (
  key: Redacted.Redacted<string>,
  identity: ProjectFilesIdentity,
) {
  const body = tokenBody(identity);
  const signature = yield* hmacSign(Redacted.value(key), `${TOKEN_DOMAIN}${body}`);
  return `${body}.${Hex.encode(signature)}`;
});

/** The identity a token was signed for, or undefined when it is malformed or forged. */
export const verifyProjectFilesToken = Effect.fn("ProjectFiles.verifyToken")(function* (
  key: Redacted.Redacted<string>,
  token: string,
): Effect.fn.Return<ProjectFilesIdentity | undefined> {
  const parts = token.split(".");
  if (parts.length !== 4) return undefined;
  const [envPart, orgPart, userPart, tagPart] = parts as [string, string, string, string];
  const tag = Hex.decode(tagPart);
  const environment = Base64Url.decodeString(envPart);
  const org = Base64Url.decodeString(orgPart);
  const user = Base64Url.decodeString(userPart);
  if (
    Result.isFailure(tag) ||
    Result.isFailure(environment) ||
    Result.isFailure(org) ||
    Result.isFailure(user)
  ) {
    return undefined;
  }
  const environmentId = decodeEnvironmentId(environment.success);
  if (
    Option.isNone(environmentId) ||
    org.success.trim().length === 0 ||
    user.success.trim().length === 0
  ) {
    return undefined;
  }
  const identity = {
    environmentId: environmentId.value,
    orgId: org.success,
    userId: user.success,
  };
  const body = `${envPart}.${orgPart}.${userPart}`;
  if (tokenBody(identity) !== body) return undefined;
  const valid = yield* hmacVerify(Redacted.value(key), tag.success, `${TOKEN_DOMAIN}${body}`);
  return valid ? identity : undefined;
});
