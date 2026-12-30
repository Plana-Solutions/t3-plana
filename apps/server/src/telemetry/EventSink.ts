import type { PlanaAnalyticsContext, PlanaFeedbackInput } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { PlanaEvent } from "./PlanaAnalytics.ts";

type CapturedEvent = (
  | PlanaEvent
  | {
      readonly event: "plana_feedback_submitted";
      readonly properties: Omit<PlanaFeedbackInput, "answer"> & {
        readonly schema_version: 1;
        readonly answer_id?: string;
        readonly $ai_trace_id?: string;
      };
    }
) & { readonly uuid: string; readonly capturedAt: string };

export class EventSink extends Context.Service<
  EventSink,
  {
    readonly send: (
      context: PlanaAnalyticsContext,
      events: ReadonlyArray<CapturedEvent>,
    ) => Effect.Effect<void, HttpBody.HttpBodyError | HttpClientError.HttpClientError>;
  }
>()("t3/telemetry/EventSink") {}

const questionId = "1e65c10d-ca04-4fb9-878d-c05d064e22d7";
const toSurvey = (event: CapturedEvent, surveyId?: string) => {
  if (!surveyId || event.event !== "plana_feedback_submitted") return event;
  const { message, ...properties } = event.properties;
  return {
    ...event,
    event: "survey sent",
    properties: {
      ...properties,
      $survey_id: surveyId,
      $survey_submission_id: event.uuid,
      $survey_completed: true,
      $survey_questions: [
        { id: questionId, type: "open", question: "Vad vill du berätta för oss?" },
      ],
      [`$survey_response_${questionId}`]: message,
    },
  };
};

const makePostHog = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  return EventSink.of({
    send: Effect.fn("EventSink.send")(function* (context, events) {
      const batch = events
        .map((event) => toSurvey(event, context.surveyId))
        .map((event) => ({
          uuid: event.uuid,
          event: event.event,
          timestamp: event.capturedAt,
          distinct_id: context.userId,
          properties: {
            ...event.properties,
            organization_id: context.organizationId,
            ...(context.reportingId && { reporting_id: context.reportingId }),
            source: "plana_t3",
            $process_person_profile: false,
            $geoip_disable: true,
          },
        }));
      yield* HttpClientRequest.post("https://eu.i.posthog.com/batch/").pipe(
        HttpClientRequest.bodyJson({ api_key: context.projectToken, batch }),
        Effect.flatMap(client.execute),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );
    }),
  });
});

export const layerPostHog = Layer.effect(EventSink, makePostHog);
