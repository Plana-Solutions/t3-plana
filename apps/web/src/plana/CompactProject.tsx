import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { Button } from "../components/ui/button";
import { McpAppPageFrame } from "../mcpAppPages/McpAppPageView";
import { mcpAppPages, mcpAppPagesConnectionKey } from "../mcpAppPages/state";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { isReadOnlyPageTool, type ProjectCase, type PropertyApp } from "./projectSidebar.logic";
import { planaCatalogFor } from "./projectSidebarState";

const isCompact = Schema.is(
  Schema.Struct({
    presentation: Schema.Literal("compact"),
    case: Schema.Struct({ desk: Schema.String, key: Schema.String }),
  }),
);

export default function CompactProject({
  app,
  project,
  threadRef,
}: {
  app: PropertyApp;
  project: ProjectCase;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const { desk, key } = project;
  const pageTool = app.showCaseTool;
  const catalog = useAtomValue(planaCatalogFor(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const catalogChanges = useAtomValue(mcpAppPages.catalogChanges(environmentId));
  const changes = useAtomValue(mcpAppPages.changesFor(environmentId));
  const appChanges = useAtomValue(mcpAppPages.changesFor(environmentId, app.id));
  const result = useEnvironmentQuery(
    catalog?.app && settings && isReadOnlyPageTool(catalog.shown, pageTool)
      ? mcpAppPages.openedPage({
          environmentId,
          pageTool,
          rowId: null,
          inline: true,
          connection: mcpAppPagesConnectionKey(settings),
          arguments: { desk, key, presentation: "compact" },
          refreshGeneration: changes + appChanges + catalogChanges,
        })
      : null,
  );
  const entry = result.data?._tag === "Ready" ? result.data.frame : null;
  const data = entry?.toolCall.result?.structuredContent;
  if (!catalog?.app || !settings || (result.isPending && !entry)) {
    return (
      <p role="status" className="text-center text-sm text-muted-foreground">{gt`Loading…`}</p>
    );
  }
  if (!entry || !isCompact(data) || data.case.desk !== desk || data.case.key !== key) {
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2 text-sm text-muted-foreground"
      >
        {gt`Could not open app page.`}
        {isReadOnlyPageTool(catalog.shown, pageTool) && (
          <Button size="sm" variant="outline" onClick={result.refresh}>{gt`Retry`}</Button>
        )}
      </div>
    );
  }
  return (
    <div className="mx-auto w-full max-w-(--chat-content-max-width) pb-6">
      <McpAppPageFrame
        key={JSON.stringify([environmentId, pageTool, desk, key, entry.document.attachmentId])}
        inline
        active
        entry={entry}
        actions={null}
        managedPropertyAppId={undefined}
        propertyAppId={app.id}
        state={catalog.pages}
        hidden={catalog.hidden}
      />
    </div>
  );
}
