import { presign } from "@distilled.cloud/aws4signer";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { orgPrefix } from "../projectFiles.ts";
import { signedAppFields, type Stage, type Storage } from "./model.ts";
import { readFileCredential } from "./storage.ts";

export const fileOperations = [
  Schema.Struct({ ...signedAppFields, operation: Schema.Literal("scope") }),
  Schema.Struct({
    ...signedAppFields,
    operation: Schema.Literal("list"),
    prefix: Schema.String,
    token: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    ...signedAppFields,
    operation: Schema.Literal("get"),
    key: Schema.String,
    expires: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 900 })),
  }),
] as const;
const denied = HttpServerResponse.empty({ status: 403 });
const reply = (value: string) =>
  HttpServerResponse.jsonUnsafe({ value }, { headers: { "cache-control": "no-store" } });

export function allowedFilePath(orgId: string, path: string, listing: boolean, ready: boolean) {
  const root = orgPrefix(orgId);
  if (!path.startsWith(root) || /[\\\u0000-\u001f]/.test(path)) return false;
  const relative = path.slice(root.length);
  if (
    !ready &&
    relative !== "files/plana-verification" &&
    !(listing && relative === "outputs/plana-verification")
  )
    return false;
  if (!/^(?:projects\/[a-z0-9][a-z0-9-]{0,36}[a-z0-9]\/)?(?:files|outputs)\//.test(relative))
    return false;
  return relative
    .split("/")
    .every(
      (part, index, parts) =>
        part !== "." && part !== ".." && (part !== "" || (listing && index === parts.length - 1)),
    );
}

export const readAppFile = Effect.fn("AppFiles.read")(function* (
  token: Redacted.Redacted<string>,
  environment: Stage,
  row: { readonly orgId: string; readonly storage: Storage },
  ready: boolean,
  input: (typeof fileOperations)[number]["Type"],
) {
  if (input.operation === "scope") return reply(orgPrefix(row.orgId));
  const path = input.operation === "list" ? input.prefix : input.key;
  if (!allowedFilePath(row.orgId, path, input.operation === "list", ready)) return denied;
  const reader = yield* readFileCredential(token, environment, row.orgId, row.storage);
  const url = new URL(reader.R2_ENDPOINT + "/" + row.storage.bucket);
  if (input.operation === "list") {
    url.searchParams.set("list-type", "2");
    url.searchParams.set("max-keys", "100");
    url.searchParams.set("prefix", input.prefix);
    if (input.token) url.searchParams.set("continuation-token", input.token);
  } else url.pathname += "/" + input.key.split("/").map(encodeURIComponent).join("/");
  return reply(
    yield* presign({
      url: url.href,
      service: "s3",
      region: "auto",
      method: "GET",
      accessKeyId: row.storage.reader,
      secretAccessKey: Redacted.make(reader.R2_SECRET_ACCESS_KEY),
      expiresIn: input.operation === "list" ? 60 : input.expires,
    }),
  );
});
