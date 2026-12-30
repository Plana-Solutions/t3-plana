import type { EnvironmentId } from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { ArrowUpIcon, ScaleIcon } from "lucide-react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";

import {
  composerDraftHasUserContent,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../composerDraftStore";
import { Button } from "../components/ui/button";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import type { ProjectCase, PropertyApp } from "./projectSidebar.logic";

export function ProjectSkillShortcuts({
  environmentId,
  app,
  project,
  draft,
  composerRef,
  disabled,
  onSend,
}: {
  environmentId: EnvironmentId;
  app: PropertyApp;
  project: ProjectCase;
  draft: ComposerThreadTarget;
  composerRef: RefObject<ChatComposerHandle | null>;
  disabled: boolean;
  onSend: () => void;
}) {
  const shortcuts = project.chatShortcuts;
  if (!shortcuts?.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-3 pb-2">
      {shortcuts.map(({ label, icon, modelContext }) => (
        <Button
          key={label}
          type="button"
          variant="outline"
          size="compact"
          disabled={disabled}
          onClick={() => {
            if (!composerRef.current?.getSendContext().providerAvailable) return;
            const store = useComposerDraftStore.getState();
            if (composerDraftHasUserContent(store.getComposerDraft(draft))) return;
            const selection = mcpAppResourceContextRecord(
              {
                environmentId,
                appId: app.id,
                pageTool: app.showCaseTool,
                arguments: { desk: project.desk, key: project.key },
                modelContext,
              },
              label,
            );
            // Send reads the mounted composer's context, which updates on render.
            flushSync(() => store.addEnvironmentContexts(draft, [selection]));
            onSend();
          }}
        >
          {icon === "scale" && <ScaleIcon aria-hidden="true" />}
          {label}
          <ArrowUpIcon aria-hidden="true" />
        </Button>
      ))}
    </div>
  );
}
