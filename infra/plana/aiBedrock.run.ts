// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as AWS from "@alchemy.run/aws";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  aiGatewayAwsBedrockBaseUrl,
  buildAwsBedrockBudgetNotifications,
  buildAwsBedrockInvokePolicy,
  encodeAwsBedrockByokSecret,
  PlanaAiBedrockConfig,
} from "./src/aiBedrock.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";

// Separate from PlanaPolicy so AWS providers and IAM credentials stay out of policy deploys.
export default Alchemy.Stack(
  "PlanaAiBedrock",
  {
    // AWS.providers() requires ProfileStore from Cloudflare.providers(), so provideMerge it.
    providers: AWS.providers().pipe(Layer.provideMerge(Cloudflare.providers())),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/"),
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    if (stage !== "prod") {
      return yield* Effect.die("Bedrock is only available on the production gateway.");
    }
    const { accountId, region } = yield* AWS.AWSEnvironment.current;
    const gateway = yield* Cloudflare.AI.Gateway.ref("PlanaStageGateway", { stack: "PlanaPolicy" });
    const { models, budget } = yield* PlanaAiBedrockConfig;

    const user = yield* AWS.IAM.User("BedrockUser", {
      path: "/plana/",
      inlinePolicies: {
        "bedrock-invoke": buildAwsBedrockInvokePolicy({ accountId, region, models }),
      },
    });

    const accessKey = yield* AWS.IAM.AccessKey("BedrockAccessKey", {
      userName: user.userName,
    });

    yield* Cloudflare.AI.ProviderKey("BedrockKey", {
      store: { storeId: gateway.storeId, accountId: gateway.accountId },
      gatewayId: gateway.gatewayId,
      providerSlug: "aws-bedrock",
      defaultConfig: true,
      comment: `Plana managed aws-bedrock key (${stage}, ${region})`,
      value: Output.all(accessKey.accessKeyId, accessKey.secretAccessKey).pipe(
        Output.mapEffect(([accessKeyId, secretAccessKey]) =>
          secretAccessKey === undefined
            ? Effect.die(
                "BedrockAccessKey is missing secretAccessKey; replace BedrockAccessKey to rotate it.",
              )
            : Effect.succeed(encodeAwsBedrockByokSecret({ accessKeyId, secretAccessKey, region })),
        ),
      ),
    });

    // Account-wide (no Service filter) because AWS bills third-party Bedrock models (e.g. Claude) under Marketplace.
    const accountBudget =
      budget === undefined
        ? undefined
        : yield* AWS.Budgets.Budget("AwsAccountBudget", {
            budgetLimit: { amount: String(budget.amountUsd), unit: "USD" },
            notifications: buildAwsBedrockBudgetNotifications(budget.alerts),
          });

    return {
      region,
      userArn: user.userArn,
      baseUrl: Output.all(gateway.accountId, gateway.gatewayId).pipe(
        Output.map(([cfAccountId, gatewayId]) =>
          aiGatewayAwsBedrockBaseUrl({ accountId: cfAccountId, gatewayId, region }),
        ),
      ),
      ...(accountBudget === undefined ? {} : { budgetArn: accountBudget.budgetArn }),
    };
  }),
);
