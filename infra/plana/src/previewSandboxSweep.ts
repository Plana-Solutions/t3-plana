import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { isEphemeralPreviewStage } from "./stagePolicy.ts";

// Runtime Daytona sandboxes created by SandboxWake are persistent and outside Alchemy's resource
// graph. This resource exists so `destroy` on a `pr-<n>` stage sweeps matching sandboxes before
// deleting PlanaSandboxImage and SandboxWake.

export interface PreviewSandboxSweepProps {
  readonly stage: string;
  readonly workerName: string;
  readonly imageName: string;
}

export interface PreviewSandboxSweepAttributes {
  readonly stage: string;
  readonly workerName: string;
  readonly imageName: string;
}

export type PreviewSandboxSweep = Resource<
  "PlanaSandboxWake.PreviewSandboxSweep",
  PreviewSandboxSweepProps,
  PreviewSandboxSweepAttributes
>;

export const PreviewSandboxSweep = Resource<PreviewSandboxSweep>(
  "PlanaSandboxWake.PreviewSandboxSweep",
);

const DAYTONA_API_BASE = "https://api.daytona.com";
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const VERIFY_POLLS = 10;

const SandboxSearchPage = Schema.Struct({
  sandboxes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optional(Schema.NullOr(Schema.String)),
      status: Schema.String,
      labels: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
    }),
  ),
  next_cursor: Schema.optional(Schema.NullOr(Schema.String)),
});

const isGoneStatus = (status: string) => status === "deleted" || status === "lost";
const encodeLabelsJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

export const matchesPreviewSandbox = (
  sandbox: {
    readonly name?: string | null | undefined;
    readonly status: string;
    readonly labels?: Readonly<Record<string, string>> | null | undefined;
  },
  stage: string,
): boolean => {
  if (!isEphemeralPreviewStage(stage) || isGoneStatus(sandbox.status)) return false;
  const prefix = `${stage}-`;
  if (!sandbox.name?.startsWith(prefix)) return false;
  const labels = sandbox.labels ?? {};
  return labels["alchemy.stack"] === "PlanaSandboxWake" && labels["alchemy.stage"] === stage;
};

const sweepPreviewSandboxes = Effect.fn("PreviewSandboxSweep.sweep")(function* (input: {
  readonly stage: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly apiBaseUrl?: string;
}) {
  if (!isEphemeralPreviewStage(input.stage)) return;
  const baseUrl = (input.apiBaseUrl ?? DAYTONA_API_BASE).replace(/\/+$/, "");
  const client = yield* HttpClient.HttpClient;
  const prefix = `${input.stage}-`;
  const ownerLabels = encodeLabelsJson({
    "alchemy.stack": "PlanaSandboxWake",
    "alchemy.stage": input.stage,
  });

  const listMatches = Effect.fnUntraced(function* () {
    const ids: Array<string> = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = yield* HttpClientRequest.get(`${baseUrl}/sandboxes/search`, {
        urlParams: {
          name_prefix: prefix,
          labels: ownerLabels,
          limit: String(PAGE_LIMIT),
          ...(cursor ? { cursor } : {}),
        },
      }).pipe(
        HttpClientRequest.bearerToken(Redacted.value(input.apiKey)),
        client.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(SandboxSearchPage)),
      );
      for (const sandbox of response.sandboxes) {
        if (matchesPreviewSandbox(sandbox, input.stage)) {
          ids.push(sandbox.id);
        }
      }
      cursor = response.next_cursor ?? undefined;
      if (!cursor) return { ids, truncated: false };
    }
    return { ids, truncated: true };
  });

  const remove = (sandboxId: string) =>
    HttpClientRequest.make("DELETE")(`${baseUrl}/sandboxes/${encodeURIComponent(sandboxId)}`).pipe(
      HttpClientRequest.bearerToken(Redacted.value(input.apiKey)),
      client.execute,
      Effect.flatMap((response) =>
        response.status === 404
          ? Effect.void
          : HttpClientResponse.filterStatusOk(response).pipe(Effect.asVoid),
      ),
    );

  const initial = yield* listMatches();
  if (initial.ids.length === 0 && !initial.truncated) return;

  yield* Effect.forEach(initial.ids, remove, { concurrency: 4, discard: true });

  for (let poll = 0; poll < VERIFY_POLLS; poll++) {
    const remaining = yield* listMatches();
    if (!remaining.truncated && remaining.ids.length === 0) return;
    if (poll + 1 < VERIFY_POLLS) {
      yield* Effect.sleep("2 seconds");
    } else {
      return yield* Effect.die(
        `Preview Daytona sandbox sweep for '${input.stage}' left ${remaining.ids.length} sandbox(es) behind (truncated=${remaining.truncated}).`,
      );
    }
  }
});

export const PreviewSandboxSweepProvider = () =>
  Provider.succeed(PreviewSandboxSweep, {
    reconcile: ({ news }) =>
      Effect.succeed({
        stage: news.stage,
        workerName: news.workerName,
        imageName: news.imageName,
      }),
    read: ({ output }) => Effect.succeed(output),
    delete: Effect.fn("PreviewSandboxSweep.delete")(function* ({ olds }) {
      if (!isEphemeralPreviewStage(olds.stage)) return;
      const apiKey = yield* Config.schema(
        Schema.RedactedFromValue(Schema.NonEmptyString),
        "DAYTONA_SANDBOX_WAKE_API_KEY",
      );
      yield* sweepPreviewSandboxes({ stage: olds.stage, apiKey }).pipe(
        Effect.provide(FetchHttpClient.layer),
      );
    }),
    list: () => Effect.succeed([]),
  });
