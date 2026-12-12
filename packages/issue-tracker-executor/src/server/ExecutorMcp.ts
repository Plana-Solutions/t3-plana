import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export class ExecutorMcpError extends Schema.TaggedError<ExecutorMcpError>()("ExecutorMcpError", {
  reason: Schema.Literals(["off", "unauthorized", "failed"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class ExecutorMcp extends Context.Service<
  ExecutorMcp,
  {
    readonly server: Effect.Effect<
      {
        readonly origin: string;
        readonly fingerprint: string;
        readonly hiddenApps: ReadonlySet<string>;
      },
      ExecutorMcpError
    >;
    readonly callTool: (
      name: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<unknown, ExecutorMcpError>;
  }
>()("@t3tools/issue-tracker-executor/server/ExecutorMcp") {}

export const decodeExecutorCall = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.String,
    execution: Schema.optional(
      Schema.Struct({
        value: Schema.optional(
          Schema.Struct({
            ok: Schema.Boolean,
            value: Schema.optional(Schema.Unknown),
            error: Schema.optional(Schema.Unknown),
          }),
        ),
      }),
    ),
  }),
);

export const unfinishedExecutorCall = (tool: string, status: string) =>
  `Executor did not finish ${tool} (${status}). If it waits for approval, allow the tool in Executor.`;

export type ExecutorCallUnwrapped =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error?: unknown;
      readonly message?: string;
      readonly unknownTool?: boolean;
    };

export function unwrapExecutorCall(tool: string, raw: unknown): ExecutorCallUnwrapped {
  const answer = Option.getOrUndefined(decodeExecutorCall(raw));
  const run = answer?.execution?.value;
  if (!answer || answer.status !== "completed" || !run) {
    return { ok: false, message: unfinishedExecutorCall(tool, answer?.status ?? "unreadable") };
  }
  if (!run.ok) {
    const unknownTool = Predicate.isObject(run.error) && run.error["kind"] === "UnknownTool";
    return { ok: false, error: run.error, unknownTool };
  }
  return { ok: true, value: run.value };
}
