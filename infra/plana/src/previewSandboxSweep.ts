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

// Runtime Daytona sandboxes and retained superseded preview images live outside Alchemy's delete
// graph. This resource's delete handler sweeps stage-owned preview sandboxes first and then removes
// all stage-owned preview image generations on `pr-<n>` teardown.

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
const DELETE_MAX_RETRIES = 10;
const DELETE_RETRY_DELAY = "5 seconds";
const VERIFY_POLLS = 60;
const VERIFY_POLL_DELAY = "5 seconds";
const STABLE_ABSENCE_POLLS = 3;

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

const ImageListPage = Schema.Struct({
  images: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optional(Schema.NullOr(Schema.String)),
      platform: Schema.optional(Schema.Boolean),
    }),
  ),
  next_cursor: Schema.optional(Schema.NullOr(Schema.String)),
});

const isGoneStatus = (status: string) => status === "deleted" || status === "lost";
const encodeLabelsJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

export const previewImageNamePrefix = (stage: string): string =>
  `planasandboxwake-planasandboximage-${stage}-`;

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

const ALCHEMY_BASE32_SUFFIX_PATTERN = /^[a-z2-7]{16}$/u;

export const matchesPreviewImage = (
  image: {
    readonly name?: string | null | undefined;
    readonly platform?: boolean | undefined;
  },
  stage: string,
): boolean => {
  if (!isEphemeralPreviewStage(stage) || image.platform === true) return false;
  const prefix = previewImageNamePrefix(stage);
  if (!image.name?.startsWith(prefix)) return false;
  return ALCHEMY_BASE32_SUFFIX_PATTERN.test(image.name.slice(prefix.length));
};

const deleteWithRetry = Effect.fn("PreviewSandboxSweep.deleteWithRetry")(function* (
  url: string,
  apiKey: Redacted.Redacted<string>,
) {
  const client = yield* HttpClient.HttpClient;
  for (let attempt = 1; attempt <= DELETE_MAX_RETRIES; attempt++) {
    const response = yield* HttpClientRequest.make("DELETE")(url).pipe(
      HttpClientRequest.bearerToken(Redacted.value(apiKey)),
      client.execute,
    );
    if (response.status === 404 || (response.status >= 200 && response.status < 300)) {
      return;
    }
    if ((response.status === 409 || response.status === 429) && attempt < DELETE_MAX_RETRIES) {
      yield* Effect.sleep(DELETE_RETRY_DELAY);
      continue;
    }
    yield* HttpClientResponse.filterStatusOk(response);
    return;
  }
});

/** Sweeps `pr-<n>-*` Daytona sandboxes (waiting up to ~5 min) and then deletes stage-owned preview images. */
export const sweepPreviewSandboxes = Effect.fn("PreviewSandboxSweep.sweep")(function* (input: {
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

  const listMatchingSandboxes = Effect.fnUntraced(function* () {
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

  // Require consecutive complete empty searches (even when initially empty) so Daytona's
  // search-index lag cannot skip orphaned preview sandboxes before image cleanup runs.
  const deletedIds = new Set<string>();
  let consecutiveEmpty = 0;
  let lastResult: { readonly ids: ReadonlyArray<string>; readonly truncated: boolean } = {
    ids: [],
    truncated: false,
  };
  for (let poll = 0; poll < VERIFY_POLLS; poll++) {
    const current = yield* listMatchingSandboxes();
    lastResult = current;
    if (!current.truncated && current.ids.length === 0) {
      consecutiveEmpty += 1;
      if (consecutiveEmpty >= STABLE_ABSENCE_POLLS) break;
    } else {
      consecutiveEmpty = 0;
      const toDelete = current.ids.filter((id) => !deletedIds.has(id));
      if (toDelete.length > 0) {
        yield* Effect.forEach(
          toDelete,
          (sandboxId) =>
            deleteWithRetry(`${baseUrl}/sandboxes/${encodeURIComponent(sandboxId)}`, input.apiKey),
          { concurrency: 4, discard: true },
        );
        for (const id of toDelete) deletedIds.add(id);
      }
    }
    if (poll + 1 < VERIFY_POLLS) {
      yield* Effect.sleep(VERIFY_POLL_DELAY);
    }
  }
  if (consecutiveEmpty < STABLE_ABSENCE_POLLS) {
    return yield* Effect.die(
      `Preview Daytona sandbox sweep for '${input.stage}' left ${lastResult.ids.length} sandbox(es) behind (truncated=${lastResult.truncated}, consecutiveEmpty=${consecutiveEmpty}/${STABLE_ABSENCE_POLLS}).`,
    );
  }

  // Once all stage-owned sandboxes are gone, remove all retained preview image generations.
  const imageIds: Array<string> = [];
  let imageCursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const response = yield* HttpClientRequest.get(`${baseUrl}/images/search`, {
      urlParams: {
        name_prefix: previewImageNamePrefix(input.stage),
        anonymous: "false",
        platform: "false",
        limit: String(PAGE_LIMIT),
        ...(imageCursor ? { cursor: imageCursor } : {}),
      },
    }).pipe(
      HttpClientRequest.bearerToken(Redacted.value(input.apiKey)),
      client.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ImageListPage)),
    );
    for (const image of response.images) {
      if (matchesPreviewImage(image, input.stage)) {
        imageIds.push(image.id);
      }
    }
    imageCursor = response.next_cursor ?? undefined;
    if (!imageCursor) break;
  }

  if (imageIds.length > 0) {
    yield* Effect.forEach(
      imageIds,
      (imageId) =>
        deleteWithRetry(`${baseUrl}/images/${encodeURIComponent(imageId)}`, input.apiKey),
      { concurrency: 4, discard: true },
    );
  }
  if (imageCursor) {
    return yield* Effect.die(
      `Preview Daytona image sweep for '${input.stage}' exceeded ${MAX_PAGES} pages; re-run teardown to finish cleanup.`,
    );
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
      // Dedicated deploy-only cleanup credential so the runtime SandboxWake Worker never holds image-delete authority.
      const apiKey = yield* Config.schema(
        Schema.RedactedFromValue(Schema.NonEmptyString),
        "DAYTONA_PREVIEW_CLEANUP_API_KEY",
      );
      yield* sweepPreviewSandboxes({ stage: olds.stage, apiKey }).pipe(
        Effect.provide(FetchHttpClient.layer),
      );
    }),
    list: () => Effect.succeed([]),
  });
