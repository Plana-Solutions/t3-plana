import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AppWindowIcon, Building2Icon, FilesIcon, LayoutDashboardIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { planaCatalogFor } from "./projectSidebarState";
import { prefetchAppPage } from "../mcpAppPages/McpAppPagesSidebarGroup";
import { useDocumentTarget, localDocumentsEnabled } from "./localDocuments/LocalDocumentsButton";
import { ThreadDetailsCard } from "../components/chat/ThreadDetailsCard";
import { useRightPanelStore } from "../rightPanelStore";
import {
  casePageArgs,
  isReadOnlyPageTool,
  type ProjectCase,
  type PropertyApp,
} from "./projectSidebar.logic";

type Props = Pick<ComponentProps<typeof ThreadDetailsCard>, "threadRef" | "anchor" | "handle"> & {
  readonly app: PropertyApp;
  readonly project: ProjectCase;
};

const row =
  "flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";

export function ProjectDetailsCard({ app, project, ...card }: Props) {
  const gt = useGT();
  const { environmentId } = card.threadRef;
  const { desk, key, title, state, properties, sidebarSections } = project;
  const files = sidebarSections?.find((section) => section.id === "files");
  const shown = useAtomValue(planaCatalogFor(environmentId))?.shown ?? [];
  const documents = useDocumentTarget(environmentId);
  const library = documents?.projectTool;
  const browserLibrary = localDocumentsEnabled && documents !== null && !documents.app;
  const propertyTool = app.showPropertyTool;
  const caseArgs = casePageArgs(app, desk, key);
  const params = { environmentId, pageTool: app.showCaseTool };
  const filePage =
    app.filesTool && project.supportsCompactView
      ? { pageTool: app.filesTool, args: { desk, caseKey: key } }
      : { pageTool: app.showCaseTool, args: { desk, key, section: "files" } };
  const prefetchFiles = () =>
    prefetchAppPage(isReadOnlyPageTool(shown, filePage.pageTool), {
      environmentId,
      pageTool: filePage.pageTool,
      arguments: filePage.args,
    });
  const to = "/$environmentId/pages/$pageTool";
  const closePopover = () =>
    useRightPanelStore.getState().setThreadPanelOpen(card.threadRef, "popover", false);
  return (
    <ThreadDetailsCard
      {...card}
      contentKey={JSON.stringify([
        desk,
        key,
        title,
        state.name,
        properties?.length,
        files?.id,
        Boolean(library || browserLibrary),
      ])}
    >
      {() => (
        <div className="p-2 text-sm">
          <div className="px-2 py-1.5">
            <div className="line-clamp-2 wrap-anywhere font-medium">{title}</div>
            <div className="truncate text-xs text-muted-foreground">
              {state.displayName ?? state.name}
            </div>
          </div>
          {propertyTool &&
            properties?.map((property) => {
              const prefetch = () =>
                prefetchAppPage(isReadOnlyPageTool(shown, propertyTool), {
                  environmentId,
                  pageTool: propertyTool,
                  arguments: { id: property.id },
                });
              return (
                <Link
                  key={property.id}
                  onClick={closePopover}
                  onPointerEnter={prefetch}
                  onFocus={prefetch}
                  preload="intent"
                  className={row}
                  to={to}
                  params={{ environmentId, pageTool: propertyTool }}
                  search={{ args: { id: property.id } }}
                >
                  <Building2Icon />
                  <span className="truncate">{property.title}</span>
                </Link>
              );
            })}
          <div className="mt-1 border-t pt-1">
            {files && (
              <Link
                className={row}
                onClick={closePopover}
                onPointerEnter={prefetchFiles}
                onFocus={prefetchFiles}
                preload="intent"
                to={to}
                params={{ environmentId, pageTool: filePage.pageTool }}
                search={{ args: filePage.args }}
              >
                <FilesIcon />
                <span className="truncate">{files.label}</span>
              </Link>
            )}
            {library && (
              <Link
                className={row}
                to={to}
                onClick={closePopover}
                onPointerEnter={() =>
                  prefetchAppPage(isReadOnlyPageTool(shown, library), {
                    environmentId,
                    pageTool: library,
                    arguments: { project: { app: app.id, desk, key } },
                  })
                }
                onFocus={() =>
                  prefetchAppPage(isReadOnlyPageTool(shown, library), {
                    environmentId,
                    pageTool: library,
                    arguments: { project: { app: app.id, desk, key } },
                  })
                }
                preload="intent"
                params={{ environmentId, pageTool: library }}
                search={{ args: { project: { app: app.id, desk, key } } }}
              >
                <AppWindowIcon />
                <span className="truncate">{gt`Working documents`}</span>
              </Link>
            )}
            {browserLibrary && (
              <Link
                className={row}
                to="/$environmentId/pages/local/documents"
                onClick={closePopover}
                params={{ environmentId }}
                search={{ project: { app: app.id, desk, key, title } }}
              >
                <AppWindowIcon />
                <span className="truncate">{gt`Working documents`}</span>
              </Link>
            )}
            {!project.supportsCompactView && (
              <Link
                className={row}
                to={to}
                params={params}
                search={{ args: caseArgs }}
                onClick={closePopover}
                onPointerEnter={() =>
                  prefetchAppPage(isReadOnlyPageTool(shown, app.showCaseTool), {
                    environmentId,
                    pageTool: app.showCaseTool,
                    arguments: caseArgs,
                  })
                }
                onFocus={() =>
                  prefetchAppPage(isReadOnlyPageTool(shown, app.showCaseTool), {
                    environmentId,
                    pageTool: app.showCaseTool,
                    arguments: caseArgs,
                  })
                }
                preload="intent"
              >
                <LayoutDashboardIcon />
                {gt`Overview`}
              </Link>
            )}
          </div>
        </div>
      )}
    </ThreadDetailsCard>
  );
}
