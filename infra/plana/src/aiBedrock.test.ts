import { assert, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";

import {
  aiGatewayAwsBedrockBaseUrl,
  buildAwsBedrockInvokePolicy,
  encodeAwsBedrockByokSecret,
} from "./aiBedrock.ts";

it("formats Cloudflare AI Gateway Bedrock runtime URL and redacted BYOK JSON secret", () => {
  assert.equal(
    aiGatewayAwsBedrockBaseUrl({
      accountId: "cf-account-123",
      gatewayId: "plana",
      region: "eu-north-1",
    }),
    "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana/aws-bedrock/bedrock-runtime/eu-north-1",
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

it("builds invocation-only IAM policy via bedrockModelArns across geographic profiles and partitions", () => {
  const policy = buildAwsBedrockInvokePolicy({
    accountId: "123456789012",
    region: "eusc-de-east-1",
    models: [
      "eu.anthropic.claude-sonnet-5-5",
      "global.openai.gpt-6.3-astra",
      "amazon.nova-pro-v1:0",
    ],
  });
  const [statement] = policy.Statement;
  assert.isDefined(statement);
  assert.deepEqual(statement?.Action, [
    "bedrock:InvokeModel",
    "bedrock:InvokeModelWithResponseStream",
    "bedrock:CountTokens",
  ]);
  assert.deepEqual(statement?.Resource, [
    "arn:aws-eusc:bedrock:eusc-de-east-1:123456789012:inference-profile/eu.anthropic.claude-sonnet-5-5",
    "arn:aws-eusc:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5",
    "arn:aws-eusc:bedrock:eusc-de-east-1:123456789012:inference-profile/global.openai.gpt-6.3-astra",
    "arn:aws-eusc:bedrock:*::foundation-model/openai.gpt-6.3-astra",
    "arn:aws-eusc:bedrock:eusc-de-east-1::foundation-model/amazon.nova-pro-v1:0",
  ]);
});
