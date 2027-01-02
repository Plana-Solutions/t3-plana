import * as AxiomCredentials from "@distilled.cloud/axiom/Credentials";
import { ingestToDataset } from "@distilled.cloud/axiom/edge-ingest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as Response from "effect/http/HttpClientResponse";

export const spendQuery = (dataset: string, threshold: number) =>
  [
    `['${dataset}']`,
    `| where estimatedUsd >= ${threshold} and isnotempty(orgId)`,
    `| project companyMonth = strcat(orgId, ' / ', month), estimatedUsd`,
  ].join("\n");

export const spendWindows = (scheduledTime: number) => {
  const end = DateTime.makeUnsafe(scheduledTime);
  const start = DateTime.startOf(end, "month");
  const windows = [];
  // Recheck the closed month for a day to include late requests around midnight.
  if (DateTime.toPartsUtc(end).day === 1) {
    windows.push({
      start: DateTime.formatIso(DateTime.subtract(start, { months: 1 })),
      end: DateTime.formatIso(start),
    });
  }
  if (scheduledTime > DateTime.toEpochMillis(start))
    windows.push({ start: DateTime.formatIso(start), end: DateTime.formatIso(end) });
  return windows;
};

const Analytics = Schema.Struct({
  errors: Schema.optional(Schema.Null),
  data: Schema.Struct({
    viewer: Schema.Struct({
      accounts: Schema.Tuple([
        Schema.Struct({
          totals: Schema.Array(
            Schema.Struct({
              dimensions: Schema.Struct({ orgId: Schema.String }),
              sum: Schema.Struct({ cost: Schema.Finite }),
            }),
          ),
        }),
      ]),
    }),
  }),
});

const encodeSpendRows = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ orgId: Schema.String, month: Schema.String, estimatedUsd: Schema.Finite }),
    ),
  ),
);

const query = `query ($account: string!, $gateways: [string!]!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    totals: aiGatewayRequestsAdaptiveGroups(limit: 1000, orderBy: [sum_cost_DESC],
      filter: {gateway_in: $gateways, datetime_geq: $start, datetime_lt: $end}) {
      dimensions { orgId: metadataValue(key: "orgId") }
      sum { cost }
    }
  } }
}`;

export const recordSpend = Effect.fn("AiSpend.record")(function* (input: {
  scheduledTime: number;
  account: string;
  gateway: string;
  token: Redacted.Redacted<string>;
  dataset: string;
  edgeUrl: string;
  ingestToken: Redacted.Redacted<string>;
}) {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  for (const window of spendWindows(input.scheduledTime)) {
    const result = yield* client
      .execute(
        Request.post("https://api.cloudflare.com/client/v4/graphql").pipe(
          Request.bearerToken(input.token),
          Request.bodyJsonUnsafe({
            query,
            // Include pre-migration usage in month-to-date snapshots and late arrivals.
            variables: { account: input.account, gateways: [input.gateway, "plana"], ...window },
          }),
        ),
      )
      .pipe(Effect.flatMap(Response.schemaBodyJson(Analytics)));
    const totals = result.data.viewer.accounts[0].totals;
    const rows = totals.map(({ dimensions, sum }) => ({
      orgId: dimensions.orgId,
      month: window.start.slice(0, 7),
      estimatedUsd: sum.cost,
    }));
    if (rows.length === 0) continue;
    const receipt = yield* ingestToDataset({
      dataset_id: input.dataset,
      body: yield* encodeSpendRows(rows),
    }).pipe(
      Effect.provide(
        AxiomCredentials.fromApiKey({ apiKey: input.ingestToken, apiBaseUrl: input.edgeUrl }),
      ),
    );
    if (receipt.failed !== 0 || receipt.ingested !== rows.length)
      return yield* Effect.die("Incomplete AI spend ingestion");
    if (rows.length === 1000) yield* Effect.logWarning("AI spend company query reached its limit");
  }
});
