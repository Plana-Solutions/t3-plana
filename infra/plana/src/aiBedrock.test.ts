import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";

import {
  aiGatewayAwsBedrockBaseUrl,
  buildAwsBedrockBudgetNotifications,
  buildAwsBedrockInvokePolicy,
  encodeAwsBedrockByokSecret,
  PlanaAiBedrockConfig,
} from "./aiBedrock.ts";

const readConfig = (env: Record<string, string>) =>
  PlanaAiBedrockConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

it("formats Cloudflare AI Gateway Bedrock runtime URL and redacted BYOK JSON secret", () => {
  assert.equal(
    aiGatewayAwsBedrockBaseUrl({
      accountId: "cf-account-123",
      gatewayId: "plana-prod",
      region: "eu-north-1",
    }),
    "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana-prod/aws-bedrock/bedrock-runtime/eu-north-1",
  );

  const secret = encodeAwsBedrockByokSecret({
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: Redacted.make("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
    region: "eu-north-1",
  });
  assert.deepEqual(JSON.parse(Redacted.value(secret)), {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "eu-north-1",
  });
});

it("builds invocation-only IAM policy via bedrockModelArns across partitions", () => {
  const policy = buildAwsBedrockInvokePolicy({
    accountId: "123456789012",
    region: "eusc-de-east-1",
    models: ["eu.anthropic.claude-sonnet-4-6", "amazon.nova-pro-v1:0"],
  });
  const [statement] = policy.Statement;
  assert.isDefined(statement);
  assert.deepEqual(statement?.Action, [
    "bedrock:InvokeModel",
    "bedrock:InvokeModelWithResponseStream",
    "bedrock:CountTokens",
  ]);
  assert.deepEqual(statement?.Resource, [
    "arn:aws-eusc:bedrock:eusc-de-east-1:123456789012:inference-profile/eu.anthropic.claude-sonnet-4-6",
    "arn:aws-eusc:bedrock:*::foundation-model/anthropic.claude-sonnet-4-6",
    "arn:aws-eusc:bedrock:eusc-de-east-1::foundation-model/amazon.nova-pro-v1:0",
  ]);
});

it.effect("validates required models, profile ARNs, and budget subscriber constraints", () =>
  Effect.gen(function* () {
    const minimal = yield* readConfig({
      AWS_BEDROCK_MODELS: "eu.anthropic.claude-sonnet-4-6, eu.anthropic.claude-sonnet-4-6",
      AWS_BEDROCK_MONTHLY_BUDGET_USD: "   ",
      AWS_BEDROCK_BUDGET_ALERTS: "   ",
    });
    assert.deepEqual(minimal, {
      models: ["eu.anthropic.claude-sonnet-4-6"],
      budget: undefined,
    });

    const withBudget = yield* readConfig({
      AWS_BEDROCK_MODELS: "eu.anthropic.claude-sonnet-4-6, amazon.nova-pro-v1:0",
      AWS_BEDROCK_MONTHLY_BUDGET_USD: " 250 ",
      AWS_BEDROCK_BUDGET_ALERTS:
        "ops@planasolutions.ai, ops@planasolutions.ai, arn:aws:sns:eu-north-1:123456789012:bedrock-alerts",
    });
    assert.deepEqual(withBudget, {
      models: ["eu.anthropic.claude-sonnet-4-6", "amazon.nova-pro-v1:0"],
      budget: {
        amountUsd: 250,
        alerts: ["ops@planasolutions.ai", "arn:aws:sns:eu-north-1:123456789012:bedrock-alerts"],
      },
    });

    // Missing, blank, comma-only, or bare inference-profile ARN models fail.
    for (const invalidEnv of [
      {},
      { AWS_BEDROCK_MODELS: "   " },
      { AWS_BEDROCK_MODELS: " , " },
      {
        AWS_BEDROCK_MODELS:
          "arn:aws:bedrock:eu-north-1:123456789012:inference-profile/eu.anthropic.claude-sonnet-4-6",
      },
      // Budget without alerts, alerts without budget, negative budget, or >1 SNS subscriber.
      {
        AWS_BEDROCK_MODELS: "eu.anthropic.claude-sonnet-4-6",
        AWS_BEDROCK_MONTHLY_BUDGET_USD: "100",
      },
      {
        AWS_BEDROCK_MODELS: "eu.anthropic.claude-sonnet-4-6",
        AWS_BEDROCK_BUDGET_ALERTS: "ops@planasolutions.ai",
      },
      {
        AWS_BEDROCK_MODELS: "eu.anthropic.claude-sonnet-4-6",
        AWS_BEDROCK_MONTHLY_BUDGET_USD: "-5",
        AWS_BEDROCK_BUDGET_ALERTS: "ops@planasolutions.ai",
      },
      {
        AWS_BEDROCK_MODELS: "eu.anthropic.claude-sonnet-4-6",
        AWS_BEDROCK_MONTHLY_BUDGET_USD: "100",
        AWS_BEDROCK_BUDGET_ALERTS:
          "arn:aws:sns:eu-north-1:123456789012:a, arn:aws:sns:eu-north-1:123456789012:b",
      },
      {
        AWS_BEDROCK_MODELS: "eu.anthropic.claude-sonnet-4-6",
        AWS_BEDROCK_MONTHLY_BUDGET_USD: "100",
        AWS_BEDROCK_BUDGET_ALERTS: Array.from(
          { length: 11 },
          (_, index) => `ops${index}@planasolutions.ai`,
        ).join(","),
      },
    ]) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(readConfig(invalidEnv))));
    }
  }),
);

it("deduplicates budget subscribers across email and SNS thresholds", () => {
  const alerts = buildAwsBedrockBudgetNotifications([
    "ops@planasolutions.ai",
    "ops@planasolutions.ai",
    "arn:aws:sns:eu-north-1:123456789012:bedrock-alerts",
  ]);
  assert.deepEqual(
    alerts.map((alert) => [alert.notificationType, alert.threshold, alert.subscribers]),
    [
      [
        "ACTUAL",
        80,
        [
          { subscriptionType: "EMAIL", address: "ops@planasolutions.ai" },
          {
            subscriptionType: "SNS",
            address: "arn:aws:sns:eu-north-1:123456789012:bedrock-alerts",
          },
        ],
      ],
      [
        "FORECASTED",
        100,
        [
          { subscriptionType: "EMAIL", address: "ops@planasolutions.ai" },
          {
            subscriptionType: "SNS",
            address: "arn:aws:sns:eu-north-1:123456789012:bedrock-alerts",
          },
        ],
      ],
    ],
  );
});
