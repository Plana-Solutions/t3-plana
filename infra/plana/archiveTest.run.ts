// Throwaway: a real Daytona sandbox archiving to a real EU R2 bucket, for testing PR #42.
// Not committed. `BOX` names the sandbox generation; unset deploys no sandbox.
import * as NodeCrypto from "node:crypto";

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DaytonaV2 from "@alchemy.run/daytona/v2";
import { EnvironmentId } from "@t3tools/contracts";
import { planaSandboxInput } from "@t3tools/sandbox-core/bootstrap/sandboxBlueprint";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as State from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { PlanaSandboxImage } from "./src/sandboxImage.ts";

const ENV_PASSTHROUGH = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_HOSTED_APP_URL",
  "T3CODE_WORKSPACE_MCP_TOKEN",
  "ANTHROPIC_API_KEY",
  "IS_SANDBOX",
] as const;

export default Alchemy.Stack(
  "PlanaArchiveTest",
  {
    providers: DaytonaV2.providers().pipe(Layer.provideMerge(Cloudflare.providers())),
    state: State.localState(),
  },
  Effect.gen(function* () {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID!;
    const bucket = yield* Cloudflare.R2.Bucket("ArchiveTestState", { jurisdiction: "eu" });
    const token = yield* Cloudflare.ApiToken.AccountApiToken("ArchiveTestStateToken", {
      policies: [
        {
          effect: "allow",
          permissionGroups: [
            "Workers R2 Storage Bucket Item Read",
            "Workers R2 Storage Bucket Item Write",
          ],
          resources: bucket.bucketName.pipe(
            Output.map((name) => ({
              [`com.cloudflare.edge.r2.bucket.${accountId}_eu_${name}`]: "*",
            })),
          ),
        },
      ],
    });
    const image = yield* PlanaSandboxImage;
    const box = process.env.BOX;
    if (!box) {
      return { bucket: bucket.bucketName, image: image.name };
    }
    const environmentId = EnvironmentId.make(process.env.ARCHIVE_TEST_ENVIRONMENT_ID!);
    const input = planaSandboxInput({
      environmentId,
      orgId: process.env.PLANA_SANDBOX_ORG_ID!,
      ownerUserId: "archive-test",
      relayUrl: process.env.T3CODE_RELAY_URL!,
      extraEnv: Object.fromEntries(
        ENV_PASSTHROUGH.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])),
      ),
      stateReplica: {
        endpoint: `https://${accountId}.eu.r2.cloudflarestorage.com`,
        bucketName: "__BUCKET__",
        accessKeyId: "__KEY__",
        secretAccessKey: "__SECRET__",
      },
    });
    const sandbox = yield* DaytonaV2.Sandbox(`ArchiveTestBox${box}`, {
      name: `archive-test-${box}`,
      image,
      regionId: input.regionId,
      persistent: input.persistent,
      lifecyclePolicy: input.lifecyclePolicy,
      labels: input.labels,
      env: {
        ...input.env,
        T3CODE_ARCHIVE_S3_BUCKET: bucket.bucketName,
        T3CODE_ARCHIVE_S3_ACCESS_KEY_ID: token.tokenId,
        T3CODE_ARCHIVE_S3_SECRET_ACCESS_KEY: token.value.pipe(
          Output.map((value) =>
            NodeCrypto.createHash("sha256").update(Redacted.value(value)).digest("hex"),
          ),
        ),
      },
    });
    return {
      bucket: bucket.bucketName,
      image: image.name,
      sandboxId: sandbox.sandboxId,
      sandboxName: sandbox.name,
    };
  }),
);
