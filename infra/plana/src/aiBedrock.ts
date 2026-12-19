import { bedrockModelArns } from "@alchemy.run/aws/Bedrock";
import type { BudgetNotification } from "@alchemy.run/aws/Budgets";
import type { PolicyDocument } from "@alchemy.run/aws/IAM";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const AWS_BUDGETS_MAX_SNS_SUBSCRIBERS = 1;
const AWS_BUDGETS_MAX_EMAIL_SUBSCRIBERS = 10;

const OptionalPositiveUsd = Schema.Union([
  Schema.Trim.pipe(
    Schema.check(Schema.isMaxLength(0)),
    Schema.decodeTo(
      Schema.Undefined,
      SchemaTransformation.transform({ decode: () => undefined, encode: () => "" }),
    ),
  ),
  Schema.Trim.pipe(Schema.decodeTo(Schema.FiniteFromString), Schema.check(Schema.isGreaterThan(0))),
]);

const OptionalNonEmptyList = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Config.flatMap((raw) => {
      if (raw._tag === "None" || raw.value.trim().length === 0) {
        return Config.succeed<ReadonlyArray<string>>([]);
      }
      return Config.Array(TrimmedNonEmptyString, name);
    }),
  );

const configError = (message: string) => Config.fail(new ConfigProvider.SourceError({ message }));

const isInferenceProfileArn = (value: string) =>
  value.startsWith("arn:") &&
  (value.includes(":inference-profile/") || value.includes(":application-inference-profile/"));

export const PlanaAiBedrockConfig = Config.all({
  models: OptionalNonEmptyList("AWS_BEDROCK_MODELS"),
  monthlyBudgetUsd: Config.schema(OptionalPositiveUsd, "AWS_BEDROCK_MONTHLY_BUDGET_USD").pipe(
    Config.withDefault(undefined),
  ),
  budgetAlerts: OptionalNonEmptyList("AWS_BEDROCK_BUDGET_ALERTS"),
}).pipe(
  Config.flatMap(({ models, monthlyBudgetUsd, budgetAlerts }) => {
    const uniqueModels = [...new Set(models)];
    if (uniqueModels.length === 0) {
      return configError(
        "AWS_BEDROCK_MODELS is required (comma-separated Bedrock model IDs or geographic inference profiles such as eu.anthropic.claude-sonnet-4-6).",
      );
    }
    const [firstModel, ...restModels] = uniqueModels;
    const pinnedModels: readonly [string, ...string[]] = [firstModel!, ...restModels];
    if (
      pinnedModels.some(isInferenceProfileArn) &&
      !pinnedModels.some(
        (entry) => !entry.startsWith("arn:") || entry.includes(":foundation-model/"),
      )
    ) {
      return configError(
        "Bare inference-profile ARNs require an accompanying foundation-model ARN; pass a geographic profile ID (e.g. eu.anthropic.claude-sonnet-4-6) instead.",
      );
    }

    const uniqueAlerts = [...new Set(budgetAlerts)];
    if (monthlyBudgetUsd !== undefined && uniqueAlerts.length === 0) {
      return configError(
        "AWS_BEDROCK_MONTHLY_BUDGET_USD requires AWS_BEDROCK_BUDGET_ALERTS (at least one email or SNS topic ARN).",
      );
    }
    if (monthlyBudgetUsd === undefined && uniqueAlerts.length > 0) {
      return configError("AWS_BEDROCK_BUDGET_ALERTS requires AWS_BEDROCK_MONTHLY_BUDGET_USD.");
    }
    const snsCount = uniqueAlerts.filter((address) => address.startsWith("arn:")).length;
    const emailCount = uniqueAlerts.length - snsCount;
    if (snsCount > AWS_BUDGETS_MAX_SNS_SUBSCRIBERS) {
      return configError(
        `AWS_BEDROCK_BUDGET_ALERTS allows at most ${AWS_BUDGETS_MAX_SNS_SUBSCRIBERS} SNS subscriber per AWS Budgets notification (got ${snsCount}).`,
      );
    }
    if (emailCount > AWS_BUDGETS_MAX_EMAIL_SUBSCRIBERS) {
      return configError(
        `AWS_BEDROCK_BUDGET_ALERTS allows at most ${AWS_BUDGETS_MAX_EMAIL_SUBSCRIBERS} email subscribers per AWS Budgets notification (got ${emailCount}).`,
      );
    }

    return Config.succeed({
      models: pinnedModels,
      budget:
        monthlyBudgetUsd === undefined
          ? undefined
          : { amountUsd: monthlyBudgetUsd, alerts: uniqueAlerts },
    });
  }),
);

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

export const buildAwsBedrockBudgetNotifications = (
  addresses: ReadonlyArray<string>,
): BudgetNotification[] => {
  const unique = [...new Set(addresses)];
  if (unique.length === 0) return [];
  const subscribers = unique.map((address) => ({
    subscriptionType: address.startsWith("arn:") ? ("SNS" as const) : ("EMAIL" as const),
    address,
  }));
  return [
    {
      notificationType: "ACTUAL",
      comparisonOperator: "GREATER_THAN",
      threshold: 80,
      subscribers,
    },
    {
      notificationType: "FORECASTED",
      comparisonOperator: "GREATER_THAN",
      threshold: 100,
      subscribers,
    },
  ];
};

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
