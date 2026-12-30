import { EnvironmentId, ThreadId, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { assessmentSaved, completedAssessment } from "./planaAssessment.ts";

it("publishes only the matching case's completed review and keeps retry identity stable", () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("a") };
  const now = DateTime.makeUnsafe("2026-12-29T08:30:00Z");
  const project = { app: "municipal-dev", desk: "bygglov", key: "42" };
  const modelContext = { skill: "bygglovsprovning", documents: ["site.pdf"], reassessment: false };
  const record = {
    kind: "mcp-app-resource",
    pageTool: "municipal-dev.show_case",
    appId: project.app,
    environmentId: ref.environmentId,
    arguments: { project },
    modelContext,
  };
  const prompt = { role: "user", id: "assessment-a", context: { records: [record] } };
  const run = {
    id: "r",
    threadId: "a",
    userMessageId: prompt.id,
    status: "completed",
    requestedAt: now,
    completedAt: now,
  };
  const answer = {
    type: "assistant_message",
    runId: "r",
    threadId: "a",
    status: "completed",
    phase: "final_answer",
    parentItemId: null,
    text: "Answer [1]",
  };
  const snapshot = {
    thread: {
      createdAt: now,
      id: "a",
      issues: [
        { tracker: "executor", host: "executor", scope: "municipal-dev/bygglov", key: "42" },
      ],
    },
    runs: [run],
    messages: [prompt],
    turnItems: [
      answer,
      { ...answer, phase: "commentary", text: "internal" },
      { ...answer, runId: "other", text: "private" },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  const read = () => completedAssessment(snapshot, ref);
  const initial = read()!;
  expect(initial).toMatchObject({ key: "42", assessmentId: "initial-a", expectedRevision: 0 });
  expect(initial.assessment).toContain("Answer [1]");
  expect(initial.assessment).toContain("site.pdf");
  expect(initial.assessment).not.toMatch(/internal|private/);
  expect(read()).toEqual(initial);
  expect(assessmentSaved({ ...initial, persisted: true, revision: 1 }, initial)).toBe(true);
  expect(assessmentSaved({ ...initial, persisted: true, revision: 1, key: "99" }, initial)).toBe(
    false,
  );
  modelContext.reassessment = true;
  const later = read()!;
  expect(later.assessmentId).not.toBe(initial.assessmentId);
  run.requestedAt = DateTime.add(now, { minutes: 2 });
  expect(read()).toEqual(later);
  run.status = "interrupted";
  expect(read()).toBeNull();
  run.status = "completed";
  project.key = "43";
  expect(read()).toBeNull();
});
