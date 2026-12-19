import { bedrockModelArns } from "@alchemy.run/aws/Bedrock";
import type { PolicyDocument } from "@alchemy.run/aws/IAM";
import * as Redacted from "effect/Redacted";

/**
 * Cloudflare AI Gateway route for Amazon Bedrock's runtime API
 * (`.../aws-bedrock/bedrock-runtime/{region}/model/{model_id}/invoke`).
 */
export const aiGatewayAwsBedrockBaseUrl = (input: {
  readonly accountId: string;
  readonly gatewayId: string;
  readonly region: string;
}): string =>
  `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(input.accountId)}/${encodeURIComponent(input.gatewayId)}/aws-bedrock/bedrock-runtime/${encodeURIComponent(input.region)}`;

export const buildAwsBedrockInvokePolicy = (input: {
  readonly accountId: string;
  readonly region: string;
  readonly models: readonly [string, ...string[]];
}): PolicyDocument => ({
  Version: "2012-10-17",
  Statement: [
    {
      Sid: "AllowBedrockModelInvocation",
      Effect: "Allow",
      Action: [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:CountTokens",
      ],
      Resource: [
        ...new Set(
          input.models.flatMap((modelId) =>
            bedrockModelArns(input.region, input.accountId, modelId),
          ),
        ),
      ],
    },
  ],
});

/**
 * Encodes AWS IAM credentials in the JSON shape Cloudflare AI Gateway's `aws-bedrock` BYOK
 * provider expects so the gateway signs upstream requests with SigV4 automatically.
 */
export const encodeAwsBedrockByokSecret = (input: {
  readonly accessKeyId: string;
  readonly secretAccessKey: Redacted.Redacted<string>;
  readonly region: string;
}): Redacted.Redacted<string> =>
  Redacted.make(
    JSON.stringify({
      accessKeyId: input.accessKeyId,
      secretAccessKey: Redacted.value(input.secretAccessKey),
      region: input.region,
    }),
  );
