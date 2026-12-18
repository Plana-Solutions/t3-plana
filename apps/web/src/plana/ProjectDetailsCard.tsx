import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AppWindowIcon, Building2Icon, FilesIcon, LayoutDashboardIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useEnvironmentScope } from "../state/session";
import { Button } from "../components/ui/button";
import {
  LibraryLauncher,
  useDocumentTarget,
  localDocumentsEnabled,
} from "./localDocuments/LocalDocumentsButton";
import { ThreadDetailsCard } from "../components/chat/ThreadDetailsCard";
import { useRightPanelStore } from "../rightPanelStore";
import type { ProjectCase, PropertyApp } from "./projectSidebar.logic";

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
  const canOpen = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const documents = useDocumentTarget(environmentId);
  const library = documents?.app && documents.app.id + ".artifacts.library";
  const params = { environmentId, pageTool: app.showCaseTool };
  const to = "/$environmentId/pages/$pageTool";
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
              onClick={closePopover}
              className={row}
              to={to}
              params={{ environmentId, pageTool: app.showPropertyTool }}
              search={{ args: { id: property.id } }}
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
                to={to}
                params={params}
                search={{ args: { desk, key, section: files.id } }}
              >
                <FilesIcon />
                <span className="truncate">{files.label}</span>
              </Link>
            )}
            {canOpen &&
              documents?.appId === app.id &&
              (library ? (
                <Link
                  className={row}
                  to={to}
                  onClick={closePopover}
                  params={{ environmentId, pageTool: library }}
                  search={
                    documents.app?.projectTool === library
                      ? { args: { project: { app: app.id, desk, key } } }
                      : {}
                  }
                >
                  <AppWindowIcon />
                  {gt`Working documents`}
                </Link>
              ) : (
                localDocumentsEnabled && (
                  <LibraryLauncher
                    key={documents.scope}
                    scope={documents.scope}
                    project={project}
                    render={(open) => (
                      <Button variant="ghost" size="compact" onClick={open}>
                        <AppWindowIcon />
                        {gt`Working documents`}
                      </Button>
                    )}
                  />
                )
              ))}
            <Link
              className={row}
              to={to}
              params={params}
              search={{ args: { desk, key } }}
              onClick={closePopover}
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
