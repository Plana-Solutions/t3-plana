import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId, NonBlankString, orgFilesKey } from "@t3tools/contracts";
import type { ProjectSlug } from "@t3tools/contracts/sandbox";
import * as Alchemy from "alchemy";
import { sha256 } from "alchemy/Util/sha256";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { hmacSign, hmacVerify } from "./sandboxBackup.ts";

const FileOrganizations = Schema.fromJsonString(
  Schema.Array(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/))),
);

// Binding names are case insensitive. Better Auth ids are case sensitive.
export const companyFileId = (orgId: string) =>
  sha256(orgId).pipe(Effect.map((digest) => digest.slice(0, 24)));

export const companyFileBuckets = Effect.gen(function* () {
  // Other stages inherit dev configuration for reads only.
  const { stage } = yield* Alchemy.Stack;
  if (stage !== "dev" && stage !== "staging" && stage !== "prod") return [];
  const orgIds = yield* Config.schema(FileOrganizations, "PLANA_FILE_ORGS").pipe(
    Config.withDefault([]),
  );
  return yield* Effect.forEach(new Set(orgIds), (orgId) =>
    Effect.gen(function* () {
      const id = yield* companyFileId(orgId);
      const bucket = yield* Cloudflare.R2.Bucket(`CompanyFiles${id}`, {
        jurisdiction: "eu",
      }).pipe(RemovalPolicy.protect());
      return { id, orgId, bucket };
    }),
  );
});

export const companyFileBucketName = (stage: string, id: string) => `plana-files-${stage}-${id}`;
export const companyExecutorKey = (stage: string, id: string) => `plana-${stage}-${id}`;
export const companyFileSecretName = (id: string) => `R2_${id.toUpperCase()}`;
export const euR2Endpoint = (account: string) => `https://${account}.eu.r2.cloudflarestorage.com`;

export const orgPrefix = (orgId: string) => {
  if (!orgId.trim() || /[/\\]/.test(orgId) || orgId === "." || orgId === "..") {
    throw new Error("invalid organization id");
  }
  return `orgs/${orgId}/`;
};

export const orgProjectsPrefix = (orgId: string) => `${orgPrefix(orgId)}projects/`;

const filesRoot = (orgId: string, slug?: ProjectSlug) =>
  slug === undefined ? orgPrefix(orgId) : `${orgProjectsPrefix(orgId)}${slug}/`;

export const projectFilesPrefix = (orgId: string, slug?: ProjectSlug) => {
  if (slug !== undefined) return `${filesRoot(orgId, slug)}files/`;
  orgPrefix(orgId);
  // Company files share the key layout the browser checks uploads against.
  return orgFilesKey(orgId, "");
};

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

export interface ProjectFilesIdentity {
  readonly environmentId: EnvironmentId;
  readonly orgId: string;
  readonly userId: string;
}

const TOKEN_DOMAIN = "project-files-v1:";
const encodedId = Schema.StringFromBase64Url.pipe(Schema.decodeTo(NonBlankString));
const decodeToken = Schema.decodeUnknownOption(
  Schema.Tuple([
    Schema.StringFromBase64Url.pipe(Schema.decodeTo(EnvironmentId)),
    encodedId,
    encodedId,
    Schema.Uint8ArrayFromHex,
  ]),
);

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
  const decoded = decodeToken(token.split("."));
  if (Option.isNone(decoded)) return undefined;
  const [environmentId, orgId, userId, tag] = decoded.value;
  const identity = { environmentId, orgId, userId };
  const body = token.slice(0, token.lastIndexOf("."));
  if (tokenBody(identity) !== body) return undefined;
  return (yield* hmacVerify(Redacted.value(key), tag, `${TOKEN_DOMAIN}${body}`))
    ? identity
    : undefined;
});
