/**
 * What the Executor tracker asks of the server it runs in: the Executor connection the user
 * already chose for app pages. The tracker stores no credential of its own.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ExecutorMcpError extends Schema.TaggedError<ExecutorMcpError>()("ExecutorMcpError", {
  /** `off`: no server is chosen. `unauthorized`: the server refused T3's sign-in. */
  reason: Schema.Literals(["off", "unauthorized", "failed"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class ExecutorMcp extends Context.Service<
  ExecutorMcp,
  {
    /**
     * The chosen server's origin (`https://host`), a fingerprint that changes whenever its entry
     * or credential does, and the apps the user hid from T3.
     */
    readonly server: Effect.Effect<
      {
        readonly origin: string;
        readonly fingerprint: string;
        readonly hiddenApps: ReadonlySet<string>;
      },
      ExecutorMcpError
    >;
    /**
     * Calls one of Executor's own tools (`search`, `describe`, `call`) and answers with its
     * structured result. App tools are not listed by name; they are reached through `call`.
     */
    readonly callTool: (
      name: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<unknown, ExecutorMcpError>;
  }
>()("@t3tools/issue-tracker-executor/server/ExecutorMcp") {}

/** Executor's `call` answer for one call: how the run went, then how the tool went. */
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
