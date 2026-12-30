import {
  type ApplicationProjectEvent,
  type ApplicationStoredEvent,
  CommandId,
  OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";

export class EventStoreAppendEventsError extends Schema.TaggedError<EventStoreAppendEventsError>()(
  "EventStoreAppendEventsError",
  {
    eventCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to append ${this.eventCount} agent orchestration event(s).`;
  }
}

export class EventStoreReadEventsError extends Schema.TaggedError<EventStoreReadEventsError>()(
  "EventStoreReadEventsError",
  {
    afterSequence: Schema.optional(Schema.Number),
    threadId: Schema.optional(ThreadId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to read agent orchestration events."
      : `Failed to read agent orchestration events for thread ${this.threadId}.`;
  }
}

export const EventStoreV2Error = Schema.Union([
  EventStoreAppendEventsError,
  EventStoreReadEventsError,
]);
export type EventStoreV2Error = typeof EventStoreV2Error.Type;

export interface EventStoreV2Shape {
  readonly append: (input: {
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventStoreV2Error>;
  readonly appendProjectEvent: (
    event: OrchestrationEventStore.UnsequencedProjectEvent,
  ) => Effect.Effect<ApplicationProjectEvent, EventStoreV2Error>;
  readonly read: (input?: {
    readonly afterSequence?: number;
    readonly throughSequence?: number;
    readonly threadId?: ThreadId;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly limit?: number;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventStoreV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventStoreV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventStoreV2Error>;
  readonly latestApplicationSequence: Effect.Effect<number, EventStoreV2Error>;
  readonly publishCommitted: (events: ReadonlyArray<ApplicationStoredEvent>) => Effect.Effect<void>;
}

export class EventStoreV2 extends Context.Service<EventStoreV2, EventStoreV2Shape>()(
  "t3/orchestration-v2/EventStore/EventStoreV2",
) {}

// Waiting runs still own provider state. They can survive sleep, but not a server restart.
export const unsettledRunStatuses: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
];

export const RunAdmission = Context.Reference<{ closed: boolean } | undefined>("t3/RunAdmission", {
  defaultValue: () => undefined,
});

const layerBase: Layer.Layer<EventStoreV2, never, OrchestrationEventStore.OrchestrationEventStore> =
  Layer.effect(
    EventStoreV2,
    Effect.gen(function* () {
      const admission = yield* RunAdmission;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

      const read: EventStoreV2Shape["read"] = (input) =>
        applicationEvents
          .readAgentEvents({
            ...(input?.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
            ...(input?.throughSequence === undefined
              ? {}
              : { throughSequence: input.throughSequence }),
            ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
            ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
            ...(input?.limit === undefined ? {} : { limit: input.limit }),
          })
          .pipe(
            Stream.mapError(
              (cause) =>
                new EventStoreReadEventsError({
                  ...(input?.afterSequence === undefined
                    ? {}
                    : { afterSequence: input.afterSequence }),
                  ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                  cause,
                }),
            ),
          );

      return EventStoreV2.of({
        append: Effect.fn("EventStoreV2.append")(function (input) {
          if (
            admission?.closed &&
            input.events.some(
              (event) =>
                event.type === "run.created" ||
                (event.type === "run.updated" &&
                  unsettledRunStatuses.includes(event.payload.status)),
            )
          ) {
            return Effect.fail(
              new EventStoreAppendEventsError({
                eventCount: input.events.length,
                cause: "Server is restarting for an update.",
              }),
            );
          }
          return applicationEvents.appendAgentEvents(input).pipe(
            Effect.mapError(
              (cause) =>
                new EventStoreAppendEventsError({
                  eventCount: input.events.length,
                  cause,
                }),
            ),
          );
        }),
        appendProjectEvent: Effect.fn("EventStoreV2.appendProjectEvent")(function (event) {
          return applicationEvents
            .appendProjectEvent(event)
            .pipe(
              Effect.mapError((cause) => new EventStoreAppendEventsError({ eventCount: 1, cause })),
            );
        }),
        read,
        readByCommandId: ({ commandId }) =>
          applicationEvents
            .readAgentEvents({ commandId })
            .pipe(Stream.mapError((cause) => new EventStoreReadEventsError({ cause }))),
        latestSequence: Effect.fn("EventStoreV2.latestSequence")(function (input) {
          return applicationEvents.latestAgentSequence(input?.threadId).pipe(
            Effect.mapError(
              (cause) =>
                new EventStoreReadEventsError({
                  ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                  cause,
                }),
            ),
          );
        }),
        latestApplicationSequence: applicationEvents.latestApplicationSequence.pipe(
          Effect.mapError((cause) => new EventStoreReadEventsError({ cause })),
        ),
        publishCommitted: applicationEvents.publishCommitted,
      });
    }),
  );

export const layer: Layer.Layer<EventStoreV2, never, SqlClient.SqlClient> = layerBase.pipe(
  Layer.provide(OrchestrationEventStore.layer),
);

export const layerFromOrchestrationEventStore = layerBase;
