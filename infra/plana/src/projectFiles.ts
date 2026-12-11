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

/**
 * Every org's project documents under human paths: customer uploads at
 * `orgs/<orgId>/projects/<slug>/files/...`, agent deliverables at `.../outputs/...`.
 */
export const PlanaProjectFiles = Cloudflare.R2.Bucket("PlanaProjectFiles", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

export const orgProjectsPrefix = (orgId: string) => `orgs/${orgId}/projects/`;

export const projectFilesPrefix = (orgId: string, slug: ProjectSlug) =>
  `${orgProjectsPrefix(orgId)}${slug}/files/`;

export const projectOutputsPrefix = (orgId: string, slug: ProjectSlug) =>
  `${orgProjectsPrefix(orgId)}${slug}/outputs/`;

/** `relativePath` uses `/` separators and stays inside its folder; `..` and empty segments throw. */
const underPrefix = (prefix: string, relativePath: string) => {
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`not a relative file path: ${JSON.stringify(relativePath)}`);
  }
  return `${prefix}${relativePath}`;
};

export const projectFileKey = (orgId: string, slug: ProjectSlug, relativePath: string) =>
  underPrefix(projectFilesPrefix(orgId, slug), relativePath);

export const projectOutputKey = (orgId: string, slug: ProjectSlug, relativePath: string) =>
  underPrefix(projectOutputsPrefix(orgId, slug), relativePath);

export interface ProjectFilesIdentity {
  readonly orgId: string;
  readonly environmentId: EnvironmentId;
}

const TOKEN_DOMAIN = "project-files-v1:";
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

const tokenBody = (identity: ProjectFilesIdentity) =>
  `${Base64Url.encode(identity.environmentId)}.${Base64Url.encode(identity.orgId)}`;

/**
 * Names the sandbox and the org whose project files it may reach:
 * `<b64url environmentId>.<b64url orgId>.<HMAC>`. Deterministic, like the backup token.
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
  if (parts.length !== 3) return undefined;
  const [envPart, orgPart, tagPart] = parts as [string, string, string];
  const tag = Hex.decode(tagPart);
  const environment = Base64Url.decodeString(envPart);
  const org = Base64Url.decodeString(orgPart);
  if (Result.isFailure(tag) || Result.isFailure(environment) || Result.isFailure(org)) {
    return undefined;
  }
  const environmentId = decodeEnvironmentId(environment.success);
  if (Option.isNone(environmentId) || org.success.trim().length === 0) return undefined;
  const identity = { orgId: org.success, environmentId: environmentId.value };
  if (tokenBody(identity) !== `${envPart}.${orgPart}`) return undefined;
  const valid = yield* hmacVerify(
    Redacted.value(key),
    tag.success,
    `${TOKEN_DOMAIN}${envPart}.${orgPart}`,
  );
  return valid ? identity : undefined;
});
