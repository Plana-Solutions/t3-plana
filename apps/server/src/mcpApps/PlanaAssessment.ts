import type { RunId, ThreadId } from "@t3tools/contracts";
import {
  assessmentPage,
  assessmentSaved,
  completedAssessment,
  municipalApp,
} from "@t3tools/shared/planaAssessment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { McpAppPages } from "./McpAppPages.ts";
import { McpAppRequests } from "./McpAppRequests.ts";

const make = Effect.gen(function* () {
  const store = yield* ProjectionStoreV2;
  const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
  const apps = yield* McpAppRequests;
  const pages = yield* McpAppPages;
  return {
    save: Effect.fn("PlanaAssessment.save")(function* (threadId: ThreadId, runId: RunId) {
      const records = yield* store.getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
        runIds: [runId],
        messageRunIds: [runId],
        turnItemRunId: runId,
        turnItemTypes: ["user_message", "assistant_message"],
      });
      const input = completedAssessment(records, { environmentId, threadId });
      if (!input) return;
      const result = yield* apps.callTool({
        pageTool: assessmentPage,
        name: municipalApp + ".assessments.save",
        arguments: input,
      });
      if (result.isError || !assessmentSaved(result.structuredContent, input))
        return yield* Effect.fail("Assessment save was not confirmed");
      yield* pages.notifyChanged(municipalApp);
    }),
  };
});
export class PlanaAssessment extends Context.Service<
  PlanaAssessment,
  Effect.Success<typeof make>
>()("t3/mcpApps/PlanaAssessment") {}
export const layer = Layer.effect(PlanaAssessment, make);
