import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Building2Icon, FilesIcon, LayoutDashboardIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { planaCatalogFor } from "./projectSidebarState";
import { appPageLinkProps } from "../mcpAppPages/McpAppPagesSidebarGroup";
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
  const pageLink = (pageTool: string, args: Record<string, unknown>) =>
    appPageLinkProps(environmentId, pageTool, { args }, isReadOnlyPageTool(shown, pageTool));
  const closePopover = () =>
    useRightPanelStore.getState().setThreadPanelOpen(card.threadRef, "popover", false);
  return (
    <ThreadDetailsCard
      {...card}
      contentKey={JSON.stringify([desk, key, title, state.name, properties?.length, files?.id])}
    >
      {() => (
        <div className="p-2 text-sm">
          <div className="px-2 py-1.5">
            <div className="line-clamp-2 wrap-anywhere font-medium">{title}</div>
            <div className="truncate text-xs text-muted-foreground">
              {state.displayName ?? state.name}
            </div>
          </div>
          {properties?.map((property) => (
            <Link
              key={property.id}
              className={row}
              onClick={closePopover}
              {...pageLink(app.showPropertyTool, { id: property.id })}
            >
              <Building2Icon />
              <span className="truncate">{property.title}</span>
            </Link>
          ))}
          <div className="mt-1 border-t pt-1">
            {files && (
              <Link
                className={row}
                onClick={closePopover}
                {...pageLink(app.showCaseTool, { desk, key, section: files.id })}
              >
                <FilesIcon />
                <span className="truncate">{files.label}</span>
              </Link>
            )}
            <Link
              className={row}
              onClick={closePopover}
              {...pageLink(app.showCaseTool, { desk, key })}
            >
              <LayoutDashboardIcon />
              {gt`Overview`}
            </Link>
          </div>
        </div>
      )}
    </ThreadDetailsCard>
  );
}
