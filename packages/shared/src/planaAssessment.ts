import {
  EXECUTOR_HOST,
  EXECUTOR_TRACKER,
  executorDeskScope,
  threadIssueKeysEqual,
  type McpAppResourceContextRecord,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

export const municipalApp = "municipal-dev";
export const permitDesk = "bygglov";
export const assessmentMessageId = (id: ThreadId) => "assessment-" + id;

const isCase = Schema.is(
  Schema.Struct({
    project: Schema.Struct({
      app: Schema.Literal(municipalApp),
      desk: Schema.Literal(permitDesk),
      key: Schema.NonEmptyString,
    }),
  }),
);

const isReceipt = Schema.is(
  Schema.Struct({
    persisted: Schema.Literal(true),
    revision: Schema.Int.check(Schema.isGreaterThan(0)),
    assessmentId: Schema.String,
    key: Schema.String,
    desk: Schema.Literal(permitDesk),
  }),
);

export function assessmentSaved(value: unknown, input: { assessmentId: string; key: string }) {
  return isReceipt(value) && value.assessmentId === input.assessmentId && value.key === input.key;
}

export const assessmentPage = municipalApp + ".show_case";

export function assessmentContext(record: McpAppResourceContextRecord) {
  if (
    record.appId !== municipalApp ||
    record.pageTool !== assessmentPage ||
    record.modelContext?.skill !== "bygglovsprovning" ||
    !isCase(record.arguments)
  )
    return null;
  return { project: record.arguments.project, context: record.modelContext };
}

// Only the explicitly launched turn can publish to the organization. A later reply stays private.
export function completedAssessment(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages" | "turnItems">,
  { threadId, environmentId }: ScopedThreadRef,
) {
  const messageId = assessmentMessageId(threadId);
  const run = projection.runs.find((r) => r.userMessageId === messageId && r.threadId === threadId);
  if (
    !run ||
    run.status !== "completed" ||
    !run.completedAt ||
    projection.thread.id !== threadId ||
    projection.thread.deletedAt
  )
    return null;
  const prompt =
    projection.messages.find((m) => m.id === messageId && m.role === "user") ??
    projection.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === messageId,
    );
  const record = prompt && "context" in prompt ? prompt.context?.records[0] : undefined;
  if (
    record?.kind !== "mcp-app-resource" ||
    "payload" in record ||
    record.environmentId !== environmentId
  )
    return null;
  const assessmentInput = assessmentContext(record);
  if (!assessmentInput) return null;
  const { key, desk } = assessmentInput.project;
  const issue = {
    tracker: EXECUTOR_TRACKER,
    host: EXECUTOR_HOST,
    scope: executorDeskScope(municipalApp, desk),
    key,
  };
  if (!projection.thread.issues?.some((link) => threadIssueKeysEqual(link, issue))) return null;

  const answer = projection.turnItems.findLast(
    (item) =>
      item.type === "assistant_message" &&
      item.runId === run.id &&
      item.threadId === threadId &&
      !item.delivery &&
      item.parentItemId === null &&
      (item.phase === "final_answer" || item.phase === undefined),
  );
  if (answer?.type !== "assistant_message" || answer.streaming || answer.status !== "completed")
    return null;
  const text = answer.textOmitted
    ? projection.messages.find(
        (m) => m.id === answer.messageId && m.role === "assistant" && !m.streaming,
      )?.text
    : answer.text;
  if (!text?.trim()) return null;

  const { context } = assessmentInput;
  const assessmentId =
    context.reassessment === true
      ? "review-" + DateTime.toEpochMillis(projection.thread.createdAt) + "-" + threadId
      : "initial-" + threadId;
  const documents = Array.isArray(context.documents)
    ? context.documents.filter((name): name is string => typeof name === "string")
    : [];
  const footer = [
    "---",
    "Bedömning slutförd " +
      DateTime.formatIso(run.completedAt).slice(0, 16).replace("T", " ") +
      " UTC",
  ];
  if (documents.length)
    footer.push(
      "Underlag vid start",
      documents
        .map(
          (name) =>
            "    " +
            name.replace(/^\/mnt\/plana\/files\/Projects\/[^/]+\//, "").replace(/[\r\n]/g, " "),
        )
        .join("\n"),
    );
  if (context.omittedDocuments)
    footer.push("Fler handlingar vid start: " + Number(context.omittedDocuments));
  const assessment = text.trim() + "\n\n" + footer.join("\n\n");
  return { desk, key, assessmentId, assessment, expectedRevision: 0 };
}

export type AssessmentWrite = NonNullable<ReturnType<typeof completedAssessment>>;
