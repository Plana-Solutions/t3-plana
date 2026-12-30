import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class AgentTraceContext extends Context.Reference<{
  readonly feedback?: (
    threadId: string,
    runId: string,
    comment: string,
  ) => { traceId: string; submit: Effect.Effect<void> } | undefined;
  readonly request: (
    runId: string,
    method: string | undefined,
    start: number,
  ) =>
    | {
        traceparent: string;
        finish: (end: number, status: number | undefined) => void;
      }
    | undefined;
}>("t3/telemetry/AgentTraceContext", { defaultValue: () => ({ request: () => undefined }) }) {}
