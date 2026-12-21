import {
  EXECUTOR_HOST,
  EXECUTOR_TRACKER,
  ExecutorCaseArguments,
  parseExecutorDeskScope,
  type McpAppCallToolInput,
  type McpAppCallToolResult,
  type McpAppPageVisit,
  type PlanaAnalyticsContext,
  type ThreadIssueKey,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { TraceDriver } from "@t3tools/contracts/sandbox";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { lookupRate, priceUsage, type RateTable } from "../usage/usagePricing.ts";
import type { AnalyticsService } from "./AnalyticsService.ts";
import { modelLabel } from "./ProviderDimensions.ts";

const Interaction = Schema.Literals([
  "workspace_authenticated",
  "workspace_ready",
  "case_created",
  "case_opened",
  "case_state_set",
  "file_link_issued",
  "files_opened",
  "app_opened",
]);
type Interaction = typeof Interaction.Type;
const isInteraction = Schema.is(Interaction);

const isCase = Schema.is(ExecutorCaseArguments);
type Project = ExecutorCaseArguments & { readonly app: string };

export function linkedProject(issues: ReadonlyArray<ThreadIssueKey> = []): Project | undefined {
  const cases = issues.filter(
    (link) => link.tracker === EXECUTOR_TRACKER && link.host === EXECUTOR_HOST,
  );
  const link = cases.length === 1 ? cases[0] : undefined;
  const scope = link && parseExecutorDeskScope(link.scope);
  return scope ? { ...scope, key: link.key } : undefined;
}

// Only the projected pseudonyms enter the buffer. Project identity is shared across the org.
export interface Attribution {
  readonly binding?: symbol | null;
  readonly project?: Project | undefined;
  readonly question?: { readonly threadId: string; readonly messageId: string } | undefined;
  readonly runId?: string;
  readonly turns?: ReadonlyArray<TurnTokenUsage | undefined>;
}

function initialQuestion(
  result: {
    readonly threadId: string;
    readonly projection: { readonly runs: readonly { readonly userMessageId: string }[] };
  },
  supplied?: string,
) {
  const runs = result.projection.runs;
  const messageId = supplied ?? (runs.length === 1 ? runs[0]?.userMessageId : undefined);
  return messageId ? { threadId: result.threadId, messageId } : undefined;
}

export const turnRequested = Effect.fn("PlanaAnalytics.turnRequested")(function* (
  analytics: AnalyticsService["Service"],
  props: Readonly<Record<string, unknown>>,
  question: { readonly threadId: string; readonly messageId: string },
  issues: Effect.Effect<ReadonlyArray<ThreadIssueKey> | undefined>,
) {
  const binding = analytics.planaBinding ?? null;
  const project = binding ? linkedProject(yield* issues) : undefined;
  return yield* analytics.record("client.turn.requested", props, {
    plana: { binding, project, question },
  });
});

export function threadStarted(
  analytics: AnalyticsService["Service"],
  props: Readonly<Record<string, unknown>>,
  workspaceStrategy: string,
  result: Parameters<typeof initialQuestion>[0] & {
    readonly projection: {
      readonly thread: { readonly issues?: ReadonlyArray<ThreadIssueKey> | undefined };
    };
  },
  message: { readonly messageId?: string | undefined } | undefined,
) {
  const project = linkedProject(result.projection.thread.issues);
  return analytics
    .record("client.thread.started", { ...props, workspaceStrategy }, { plana: { project } })
    .pipe(
      Effect.andThen(
        message === undefined
          ? Effect.void
          : analytics.record("client.turn.requested", props, {
              plana: { project, question: initialQuestion(result, message.messageId) },
            }),
      ),
      Effect.ignore,
    );
}

function identifiers(context: PlanaAnalyticsContext, attribution?: Attribution) {
  const { project, question, runId } = attribution ?? {};
  const hash = (...parts: string[]) =>
    hashTelemetryId(JSON.stringify([context.organizationId, ...parts]));
  return {
    ...(project && { project_id: hash("project", project.app, project.desk, project.key) }),
    ...(question && {
      question_id: hash("question", context.userId, question.threadId, question.messageId),
    }),
    ...(runId && { run_id: hash("run", context.userId, runId) }),
  };
}

export function caseWritten(
  analytics: AnalyticsService["Service"],
  event: "case_created" | "case_state_set",
  link: ThreadIssueKey,
  started: symbol | null,
) {
  const project = linkedProject([link]);
  return project
    ? recordInteraction(analytics, event, { binding: started, project })
    : Effect.succeed(false);
}

function recordInteraction(
  analytics: AnalyticsService["Service"],
  event: Interaction,
  plana?: Attribution,
) {
  return analytics.record(`plana.${event}`, undefined, { plana });
}

// Authentication and catalog loads can both precede the first live binding. Keep them
// ordered even when the binding stream and concurrent catalog requests race.
export const trackWorkspace = Effect.fn("PlanaAnalytics.trackWorkspace")(function* (
  analytics: AnalyticsService["Service"],
) {
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let authenticated = false;
  let ready = false;
  const attempt = (binding: symbol, catalog: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        if (!authenticated) {
          authenticated = yield* recordInteraction(analytics, "workspace_authenticated", {
            binding,
          });
        }
        if (!authenticated || !catalog) return authenticated;
        if (!ready) ready = yield* recordInteraction(analytics, "workspace_ready", { binding });
        return ready;
      }),
    );

  const whenBound = Effect.fnUntraced(function* (catalog: boolean) {
    const wait = yield* Effect.cached(
      (analytics.planaBindings ?? Stream.empty).pipe(
        Stream.runForEachWhile((current) => Effect.map(attempt(current, catalog), (done) => !done)),
        Effect.forkIn(scope),
        Effect.asVoid,
      ),
    );
    return Effect.suspend(() => {
      const binding = analytics.planaBinding;
      if (!binding) return wait;
      return Effect.flatMap(attempt(binding, catalog), (done) =>
        done || analytics.planaBinding === binding ? Effect.void : wait,
      );
    });
  });

  const authenticate = yield* whenBound(false);
  yield* authenticate;
  return yield* whenBound(true);
});

export function pageVisited(analytics: AnalyticsService["Service"], visit: McpAppPageVisit) {
  const binding = analytics.planaBinding;
  if (!binding) return Effect.succeed(false);
  if (visit._tag === "case")
    return recordInteraction(analytics, "case_opened", { binding, project: visit });
  return recordInteraction(analytics, visit._tag === "files" ? "files_opened" : "app_opened", {
    binding,
  });
}

const State = Schema.Literals(["open", "closed"]);
const isCaseState = Schema.is(
  Schema.Struct({ ...ExecutorCaseArguments.fields, state: Schema.Struct({ category: State }) }),
);
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Day = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
  Schema.makeFilter((day) => {
    const date = DateTime.make(day);
    return Option.isSome(date) && DateTime.formatIsoDateUtc(date.value) === day;
  }),
);
const Outcome = Schema.Struct({
  tenant_notified_on: Schema.optionalKey(Day),
  active_minutes: Schema.optionalKey(Count),
  new_use_explored: Schema.optionalKey(Schema.Boolean),
  municipal_review: Schema.optionalKey(
    Schema.Literals(["supplement_requested", "no_supplement_requested"]),
  ),
  vacant_since: Schema.optionalKey(Day),
  lease_signed_on: Schema.optionalKey(Day),
  rent_started_on: Schema.optionalKey(Day),
});
const Assessment = Schema.Struct({
  ...ExecutorCaseArguments.fields,
  assessmentId: Schema.NonEmptyString,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  persisted: Schema.Literal(true),
  sourceQuestion: Schema.optionalKey(
    Schema.Struct({
      threadId: Schema.NonEmptyString,
      messageId: Schema.NonEmptyString,
    }),
  ),
});
const decodeSave = Schema.decodeUnknownOption(Assessment);
const decodeConfirmation = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Assessment.fields,
    confirmed: Schema.Literal(true),
    outcome: Outcome,
  }),
);

export const toolCompleted = Effect.fn("PlanaAnalytics.toolCompleted")(function (
  analytics: AnalyticsService["Service"],
  input: McpAppCallToolInput,
  result: McpAppCallToolResult,
  started: symbol | null,
) {
  if (result.isError || !("pageTool" in input) || !("name" in input)) return Effect.succeed(false);
  const app = input.pageTool.split(".")[0]!;
  const content = result.structuredContent;
  const project = (item: ExecutorCaseArguments) => ({ app, desk: item.desk, key: item.key });
  if (input.name === `${app}.cases.create` && isCase(content)) {
    return recordInteraction(analytics, "case_created", {
      binding: started,
      project: project(content),
    });
  }
  if (input.name === `${app}.cases.setState` && isCaseState(content)) {
    return analytics.record(
      "plana.case_state_set",
      { category: content.state.category },
      { plana: { binding: started, project: project(content) } },
    );
  }
  if (input.name === `${app}.files.presign`) {
    const file = { desk: input.arguments.desk, key: input.arguments.caseKey };
    return recordInteraction(analytics, "file_link_issued", {
      binding: started,
      project: isCase(file) ? project(file) : undefined,
    });
  }
  if (
    input.name === `${app}.assessments.save` ||
    input.name === `${app}.assessments.recordOutcome`
  ) {
    if (!isCase(content)) return Effect.succeed(false);
    const saved = input.name === `${app}.assessments.save`;
    return analytics.record(
      saved ? "plana.assessment_saved" : "plana.assessment_outcome_recorded",
      content,
      { plana: { binding: started, project: project(content) } },
    );
  }
  return Effect.succeed(false);
});

const Request = Schema.Struct({
  requestKind: Schema.Literal("user"),
  terminalStatus: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
  durationMs: Schema.optionalKey(Count),
  usageStatus: Schema.optionalKey(Schema.Literals(["complete", "partial", "unavailable"])),
  childUsageStatus: Schema.optionalKey(
    Schema.Literals(["none", "complete", "partial", "unavailable"]),
  ),
  providerTurns: Schema.optionalKey(Count),
  inputTokens: Schema.optionalKey(Count),
  cachedInputTokens: Schema.optionalKey(Count),
  cacheCreationTokens: Schema.optionalKey(Count),
  outputTokens: Schema.optionalKey(Count),
  reasoningTokens: Schema.optionalKey(Count),
  mixedModels: Schema.optionalKey(Schema.Boolean),
  serviceTier: Schema.optionalKey(Schema.Literals(["standard", "fast", "ultrafast", "flex"])),
});
const decodeRequest = Schema.decodeUnknownOption(Request);
const isProvider = Schema.is(TraceDriver);
const isState = Schema.is(State);

// Price each main-agent turn once. A missing rate or an incomplete turn invalidates the estimate.
function estimate(request: typeof Request.Type, turns: Attribution["turns"], rates: RateTable) {
  if (
    request.usageStatus !== "complete" ||
    !turns?.length ||
    turns.length !== request.providerTurns ||
    request.serviceTier === "flex"
  )
    return undefined;
  const speed = request.serviceTier ?? "standard";
  let total = 0;
  for (const turn of turns) {
    if (
      turn?.usageStatus !== "complete" ||
      turn.localCommand ||
      !turn.models?.length ||
      new Set(turn.models).size !== 1
    )
      return undefined;
    const model = turn.models[0]!;
    const rate = lookupRate(rates, model);
    if (!rate || (speed !== "standard" && !rate[speed])) return undefined;
    // Provider totals can combine several calls. Only individual prompts qualify for a tier.
    if (rate.contextTiers.some((tier) => turn.inputTokens > tier.thresholdTokens)) return undefined;
    const {
      inputTokens,
      outputTokens,
      cachedInputTokens = 0,
      cacheCreationTokens = 0,
      reasoningTokens = 0,
    } = turn;
    const uncachedInputTokens = inputTokens - cachedInputTokens - cacheCreationTokens;
    if (uncachedInputTokens < 0 || reasoningTokens > outputTokens) return undefined;
    const priced = priceUsage(rates, {
      model,
      speed,
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
      },
    });
    if (priced.costSource !== "modelPriced") return undefined;
    total += priced.costUsd;
  }
  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

export type PlanaEvent = NonNullable<ReturnType<typeof projectEvent>>;

// Decode with excess fields stripped. Raw attribution is never spread onto event properties.
export function projectEvent(
  context: PlanaAnalyticsContext,
  name: string,
  properties: Readonly<Record<string, unknown>> | undefined,
  attribution: Attribution | undefined,
  rates: RateTable,
) {
  const common = { schema_version: 1, ...identifiers(context, attribution) } as const;
  switch (name) {
    case "client.thread.started":
      return { event: "chat_started", properties: common } as const;
    case "client.turn.requested":
      return { event: "chat_message_sent", properties: common } as const;
    case "provider.request.completed": {
      const request = Option.getOrUndefined(decodeRequest(properties));
      if (!request) return undefined;
      const provider =
        isProvider(properties?.provider) && properties.provider !== "other"
          ? properties.provider
          : "unknown";
      const model =
        typeof properties?.observedModel === "string"
          ? modelLabel([], provider, properties.observedModel)
          : undefined;
      const cost = estimate(request, attribution?.turns, rates);
      return {
        event:
          request.terminalStatus === "completed" ? "chat_reply_completed" : "chat_reply_incomplete",
        properties: {
          ...common,
          ...request,
          provider,
          ...(model && { model }),
          cost_scope: "main_agent",
          ...(cost === undefined
            ? { cost_source: "unpriced" }
            : { cost_source: "estimated", estimated_cost_usd: cost }),
        },
      } as const;
    }
    case "plana.assessment_saved":
    case "plana.assessment_outcome_recorded": {
      const projectId = common.project_id;
      const confirmed =
        name === "plana.assessment_outcome_recorded"
          ? Option.getOrUndefined(decodeConfirmation(properties))
          : undefined;
      const receipt =
        name === "plana.assessment_saved"
          ? Option.getOrUndefined(decodeSave(properties))
          : confirmed;
      if (!projectId || !receipt) return undefined;
      const assessment_id = hashTelemetryId(
        JSON.stringify(["assessment", projectId, receipt.assessmentId]),
      );
      const fields = {
        ...common,
        ...identifiers(context, { question: receipt.sourceQuestion }),
        assessment_id,
        revision: receipt.revision,
      };
      if (!confirmed) return { event: "assessment_saved", properties: fields } as const;
      if (Object.keys(confirmed.outcome).length === 0) return undefined;
      return {
        event: "assessment_outcome_recorded",
        properties: { ...fields, ...confirmed.outcome },
      } as const;
    }
    default: {
      if (!name.startsWith("plana.")) return undefined;
      const event = name.slice("plana.".length);
      if (!isInteraction(event)) return undefined;
      const state =
        event === "case_state_set" && isState(properties?.category)
          ? { category: properties.category }
          : {};
      return { event, properties: { ...common, ...state } } as const;
    }
  }
}
