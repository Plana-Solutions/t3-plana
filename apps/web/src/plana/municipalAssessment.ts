import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  assessmentMessageId,
  completedAssessment,
  municipalApp,
  type AssessmentWrite,
} from "@t3tools/shared/planaAssessment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadDetails } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { planaCatalogFor, saveAssessment } from "./projectSidebarState";

// Hosted sandboxes can run an older T3 version until their next update.
const watching = new Set<string>();

export const isWatchingAssessment = (ref: ScopedThreadRef) => watching.has(scopedThreadKey(ref));

export function watchAssessment(ref: ScopedThreadRef, key: string, onFailure: () => void) {
  const serverSaves = appAtomRegistry.get(environmentServerConfigsAtom).get(ref.environmentId)
    ?.environment.capabilities.savesCaseAssessments;
  const id = scopedThreadKey(ref);
  if (watching.has(id)) return;
  watching.add(id);
  const sync = async () => {
    const save: { input?: AssessmentWrite } = {};
    let observedRunning = false;
    const ready = await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentThreadDetails.threadAtom(ref),
      timeoutMs: 30 * 60_000,
      predicate: (value) => {
        if (!value) return false;
        const run = value.projection.runs.find(
          (r) => r.userMessageId === assessmentMessageId(ref.threadId),
        );
        if (!run) return value.projection.runs.length > 0;
        if (run.status !== "completed") {
          observedRunning = true;
          return ["failed", "cancelled", "interrupted", "rolled_back"].includes(run.status);
        }
        const input = completedAssessment(value.projection, ref);
        if (input) save.input = input;
        return input !== null;
      },
    });
    if (!ready) return onFailure();
    const write = save.input;
    if (
      !write ||
      write.key !== key ||
      appAtomRegistry.get(planaCatalogFor(ref.environmentId))?.app?.id !== municipalApp
    )
      return;
    if (
      !(await saveAssessment(
        appAtomRegistry,
        ref.environmentId,
        write,
        !!serverSaves && observedRunning,
      ))
    )
      onFailure();
  };
  void sync()
    .catch(onFailure)
    .finally(() => watching.delete(id));
}
