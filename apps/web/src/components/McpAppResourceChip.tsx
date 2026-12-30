import type { McpAppResourceContextRecord } from "@t3tools/contracts";
import { assessmentContext } from "@t3tools/shared/planaAssessment";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AppWindowIcon, ClipboardListIcon, XIcon } from "lucide-react";
import { use } from "react";
import { ComposerContextActionsContext } from "./composerContextActions";
import { ContextChip, ContextChipAction, ContextChipLabel } from "./ContextChip";

export function McpAppResourceChip({
  record,
  draft,
  copyMarkdown,
}: {
  record: McpAppResourceContextRecord;
  draft?: boolean;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const actions = use(ComposerContextActionsContext);
  const { environmentId, pageTool, label } = record;
  if (!draft && assessmentContext(record)) {
    return (
      <ContextChip data-markdown-copy={copyMarkdown}>
        <ClipboardListIcon />
        <ContextChipLabel>{label}</ContextChipLabel>
      </ContextChip>
    );
  }
  return (
    <ContextChip kind="mention" data-markdown-copy={copyMarkdown}>
      <Link
        to="/$environmentId/pages/$pageTool"
        params={{ environmentId, pageTool }}
        search={{ args: record.arguments }}
        className="inline-flex min-w-0 items-center gap-1"
      >
        <AppWindowIcon />
        <ContextChipLabel>{label}</ContextChipLabel>
      </Link>
      {draft && actions.removeResource ? (
        <ContextChipAction
          aria-label={gt`Remove`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => actions.removeResource?.(record.contextId)}
        >
          <XIcon />
        </ContextChipAction>
      ) : null}
    </ContextChip>
  );
}
