import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { sha256 } from "alchemy/Util/sha256";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { companyFileId, orgPrefix } from "../../src/projectFiles.ts";
import { projectId, Storage, type Task } from "../../src/provisioning/model.ts";

const tokenName = (stage: string, id: string, role: string) => `plana-${stage}-${id}-${role}`;
const read = "Workers R2 Storage Bucket Item Read";
const write = "Workers R2 Storage Bucket Item Write";
const customerStack = (orgId: string, id: string) =>
  Alchemy.Stack(
    `PlanaCompany${id}`,
    {
      providers: Layer.mergeAll(Cloudflare.providers(), Infisical.providers()),
      state: Cloudflare.state(),
    },
    Effect.gen(function* () {
      const { stage } = yield* Alchemy.Stack;
      const bucket = yield* Cloudflare.R2.Bucket("Files", {
        jurisdiction: "eu",
        name: `plana-files-${stage}-${id}`,
      });
      const secret = `R2_${id.toUpperCase()}`;
      const create = Effect.fn("Company.storageAccess")(function* (role: "reader" | "parent") {
        const reader = role === "reader";
        const token = yield* Cloudflare.ApiToken.AccountApiToken(role, {
          name: tokenName(stage, id, role),
          policies: [
            Output.all(bucket.accountId, bucket.bucketName).pipe(
              Output.map(([account, name]) => ({
                effect: "allow" as const,
                permissionGroups: reader ? [read] : [read, write],
                resources: { [`com.cloudflare.edge.r2.bucket.${account}_eu_${name}`]: "*" },
              })),
            ),
          ],
        });
        yield* Infisical.Secret(`${role}Settings`, {
          project: projectId,
          environment: stage,
          name: secret,
          path: reader ? "/executor-files" : "/plana-parents",
          value: Output.all(bucket.accountId, bucket.bucketName, token.tokenId, token.value).pipe(
            Output.mapEffect(([account, bucketName, accessKeyId, value]) =>
              sha256(Redacted.value(value)).pipe(
                Effect.map((secretAccessKey) => {
                  const endpoint = `https://${account}.eu.r2.cloudflarestorage.com`;
                  return Redacted.make(
                    JSON.stringify(
                      reader
                        ? {
                            R2_ENDPOINT: endpoint,
                            R2_BUCKET: bucketName,
                            R2_ORG_PREFIX: orgPrefix(orgId),
                            R2_ACCESS_KEY_ID: accessKeyId,
                            R2_SECRET_ACCESS_KEY: secretAccessKey,
                          }
                        : {
                            orgId,
                            endpoint,
                            bucketName,
                            region: "auto",
                            accessKeyId,
                            secretAccessKey,
                          },
                    ),
                  );
                }),
              ),
            ),
          ),
        });
        return token.tokenId;
      });
      const reader = yield* create("reader");
      const parent = yield* create("parent");
      return { bucket: bucket.bucketName, account: bucket.accountId, reader, parent, secret };
    }).pipe(RemovalPolicy.protect()),
  );

const TokenPage = Schema.Struct({
  result_info: Schema.Struct({ total_pages: Schema.Int }),
  result: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      id: Schema.String,
      status: Schema.String,
      policies: Schema.Array(
        Schema.Struct({
          effect: Schema.String,
          resources: Schema.Record(Schema.String, Schema.Unknown),
          permission_groups: Schema.Array(Schema.Struct({ name: Schema.String })),
        }),
      ),
    }),
  ),
});
const parsePage = HttpClientResponse.schemaBodyJson(TokenPage);
const inventory = Effect.fn("Company.inventory")(function* () {
  const account = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID");
  const auth = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
  const tokens = new Map<string, (typeof TokenPage.Type)["result"][number]>();
  for (let page = 1; ; page++) {
    const data = yield* HttpClientRequest.get(
      `https://api.cloudflare.com/client/v4/accounts/${account}/tokens`,
    ).pipe(
      HttpClientRequest.setUrlParams({ page, per_page: 50 }),
      HttpClientRequest.bearerToken(Redacted.value(auth)),
      HttpClient.execute,
      Effect.flatMap(parsePage),
    );
    for (const token of data.result) tokens.set(token.id, token);
    if (page >= data.result_info.total_pages) break;
  }
  return { account, tokens: [...tokens.values()] };
});

export const verifyAccess = Effect.fn("Company.verifyAccess")(function* (
  storage: typeof Storage.Type,
) {
  const { account, tokens } = yield* inventory();
  for (const role of ["reader", "parent"] as const) {
    const token = tokens.find((x) => x.id === storage[role]);
    const policy = token?.policies[0];
    const expected = role === "reader" ? [read] : [read, write];
    const resource = `com.cloudflare.edge.r2.bucket.${account}_eu_${storage.bucket}`;
    if (
      storage.account !== account ||
      token?.status !== "active" ||
      token.policies.length !== 1 ||
      policy?.effect !== "allow" ||
      Object.keys(policy.resources).length !== 1 ||
      policy.resources[resource] !== "*" ||
      policy.permission_groups.length !== expected.length ||
      !expected.every((name) => policy.permission_groups.some((group) => group.name === name))
    ) {
      return yield* Effect.fail("Token policy mismatch");
    }
  }
});

const decodeStorage = Schema.decodeUnknownEffect(Storage);
export const deployStorage = Effect.fn("Company.deployStorage")(function* ({
  orgId,
  stage,
}: Pick<Task, "orgId" | "stage">) {
  const id = yield* companyFileId(orgId);
  const deployed = yield* Effect.gen(function* () {
    const plan = yield* Alchemist.plan({
      stack: customerStack(orgId, id),
      stage,
      operation: "deploy",
    });
    if (
      plan.resources.some((resource) => resource.action !== "create" && resource.action !== "noop")
    ) {
      return yield* Effect.fail("Onboarding cannot modify or remove existing resources");
    }
    const { tokens } = yield* inventory();
    // Cloudflare returns the token only once. An unrecorded success must
    // stop recovery before the provider can create another token by name.
    for (const node of Object.values(plan.native.resources)) {
      const role: string = node.resource.LogicalId;
      if (role !== "reader" && role !== "parent") continue;
      const matches = tokens.filter((t) => t.name === tokenName(stage, id, role));
      if (
        node.action === "create"
          ? matches.length !== 0 || node.state !== undefined
          : matches.length !== 1 || matches[0]?.id !== node.state.attr?.tokenId
      ) {
        return yield* Effect.fail("Ambiguous one-time token");
      }
    }
    return yield* Alchemist.apply(plan);
  }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped);
  const result = yield* decodeStorage(deployed);
  yield* verifyAccess(result);
  return result;
});
