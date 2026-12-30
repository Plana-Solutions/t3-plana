import type { EnvironmentId } from "@t3tools/contracts";
import { mcpAppResourceContextRecord } from "@t3tools/shared/composerContextReferences";
import { ArrowUpIcon } from "lucide-react";
import { Button } from "../components/ui/button";
import type { ChatComposerProps } from "../components/chat/ChatComposer";
import type { ProjectCase } from "./projectSidebar.logic";

export function projectSkillShortcuts(
  environmentId: EnvironmentId,
  appId: string,
  pageTool: string,
  project: ProjectCase,
  blocked: boolean,
): ChatComposerProps["renderContextActions"] {
  const shortcuts = project.chatShortcuts;
  if (!shortcuts?.length) return;
  const actions = new Map(
    shortcuts.map(({ label, modelContext }) => {
      const selection = mcpAppResourceContextRecord(
        {
          environmentId,
          appId,
          pageTool,
          arguments: { desk: project.desk, key: project.key },
          modelContext,
        },
        label,
      );
      return [selection.contextId + ":" + label, { label, selection }] as const;
    }),
  );
  return (disabled, onSend) => (
    <div role="group" aria-label={project.title} className="flex flex-wrap gap-1.5 px-3 pt-2">
      {Array.from(actions, ([key, { label, selection }]) => {
        return (
          <Button
            key={key}
            type="button"
            variant="outline"
            size="compact"
            disabled={blocked || disabled}
            onClick={() => onSend(selection)}
          >
            {label}
            <ArrowUpIcon aria-hidden="true" />
          </Button>
        );
      })}
    </div>
  );
}
