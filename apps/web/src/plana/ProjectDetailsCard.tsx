import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AppWindowIcon, Building2Icon, FilesIcon, LayoutDashboardIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { planaCatalogFor } from "./projectSidebarState";
import { cn } from "../lib/utils";
import { prefetchAppPage } from "../mcpAppPages/McpAppPagesSidebarGroup";
import {
  LibraryLauncher,
  useDocumentTarget,
  localDocumentsEnabled,
} from "./localDocuments/LocalDocumentsButton";
import { ThreadDetailsCard } from "../components/chat/ThreadDetailsCard";
import { useRightPanelStore } from "../rightPanelStore";
import { isReadOnlyPageTool, type ProjectCase, type PropertyApp } from "./projectSidebar.logic";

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
  const params = { environmentId, pageTool: app.showCaseTool };
  const to = "/$environmentId/pages/$pageTool";
  const closePopover = () =>
    useRightPanelStore.getState().setThreadPanelOpen(card.threadRef, "popover", false);
  const details = (openLibrary?: () => void) => (
    <ThreadDetailsCard
      {...card}
      contentKey={JSON.stringify([
        desk,
        key,
        title,
        state.name,
        properties?.length,
        files?.id,
        Boolean(library || openLibrary),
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
          {properties?.map((property) => {
            const prefetch = () =>
              prefetchAppPage(isReadOnlyPageTool(shown, app.showPropertyTool), {
                environmentId,
                pageTool: app.showPropertyTool,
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
                params={{ environmentId, pageTool: app.showPropertyTool }}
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
                onPointerEnter={() =>
                  prefetchAppPage(isReadOnlyPageTool(shown, app.showCaseTool), {
                    environmentId,
                    pageTool: app.showCaseTool,
                    arguments: { desk, key, section: files.id },
                  })
                }
                onFocus={() =>
                  prefetchAppPage(isReadOnlyPageTool(shown, app.showCaseTool), {
                    environmentId,
                    pageTool: app.showCaseTool,
                    arguments: { desk, key, section: files.id },
                  })
                }
                preload="intent"
                to={to}
                params={params}
                search={{ args: { desk, key, section: files.id } }}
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
            {openLibrary && (
              <button
                type="button"
                className={cn(row, "w-full text-start")}
                onClick={() => {
                  closePopover();
                  openLibrary();
                }}
              >
                <AppWindowIcon />
                <span className="truncate">{gt`Working documents`}</span>
              </button>
            )}
            <Link
              className={row}
              to={to}
              params={params}
              search={{ args: { desk, key } }}
              onClick={closePopover}
              onPointerEnter={() =>
                prefetchAppPage(isReadOnlyPageTool(shown, app.showCaseTool), {
                  environmentId,
                  pageTool: app.showCaseTool,
                  arguments: { desk, key },
                })
              }
              onFocus={() =>
                prefetchAppPage(isReadOnlyPageTool(shown, app.showCaseTool), {
                  environmentId,
                  pageTool: app.showCaseTool,
                  arguments: { desk, key },
                })
              }
              preload="intent"
            >
              <LayoutDashboardIcon />
              {gt`Overview`}
            </Link>
          </div>
        </div>
      )}
    </ThreadDetailsCard>
  );
  return documents && !documents.app && localDocumentsEnabled ? (
    <LibraryLauncher
      key={documents.scope}
      scope={documents.scope}
      project={{ app: app.id, desk, key, title }}
      render={details}
    />
  ) : (
    details()
  );
}
