import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT, useMessages } from "gt-react";
import { MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { resolveThreadLastVisitedAt, resolveThreadStatusPill } from "../components/Sidebar.logic";
import { ThreadStatusLabel } from "../components/ThreadStatusIndicators";
import { Badge } from "../components/ui/badge";
import { DiscoveryList, DiscoveryListRow } from "../components/ui/discovery-list";
import { useClientSettings } from "../hooks/useSettings";
import { useVisibleThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { usePrimaryUiSurfaces } from "../uiSurfaces";
import { useUiStateStore } from "../uiStateStore";
import { usePlanaProperties } from "./useActiveProperty";

export function PlanaPropertyCards({
  activeProject,
}: {
  activeProject: EnvironmentProject;
}): ReactNode {
  const gt = useGT();
  const navigate = useNavigate();
  const messages = useMessages();
  const { properties } = usePlanaProperties();
  const threads = useVisibleThreadShells();
  const threadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const devVisible = usePrimaryUiSurfaces().visible("dev");
  const lastVisitedById = useUiStateStore((state) => state.threadLastVisitedAtById);

  const propertyThreads = sortThreads(
    threads.filter(
      (thread) =>
        thread.environmentId === activeProject.environmentId &&
        thread.projectId === activeProject.id,
    ),
    threadSortOrder,
  );

  const activeThreadCount = propertyThreads.filter((thread) => isThreadWorking(thread)).length;

  return (
    <div className="pointer-events-auto mx-auto flex w-full max-w-4xl flex-col gap-5 px-4 pt-3 pb-8 sm:px-6">
      <div className="grid gap-4 md:grid-cols-2">
        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
            <T>Property</T>
          </h2>
          <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-4 text-sm">
            {devVisible ? (
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">
                  <T>Folder</T>
                </span>
                <span className="truncate font-mono text-xs text-foreground">
                  {activeProject.workspaceRoot}
                </span>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">
                <T>Properties</T>
              </span>
              <span className="font-medium text-foreground tabular-nums">{properties.length}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">
                <T>Property conversations</T>
              </span>
              <span className="flex items-center gap-2 font-medium text-foreground tabular-nums">
                {propertyThreads.length}
                {activeThreadCount > 0 ? (
                  <Badge size="sm" variant="info">
                    <T>
                      <Var>{activeThreadCount}</Var> active
                    </T>
                  </Badge>
                ) : null}
              </span>
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
            <T>Recent conversations</T>
          </h2>
          {propertyThreads.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No conversations for this property yet. Write in the chat above to get started.</T>
            </p>
          ) : (
            <DiscoveryList>
              {propertyThreads.slice(0, 5).map((thread) => {
                const threadRef = scopeThreadRef(thread.environmentId, thread.id);
                const localLastVisitedAt = lastVisitedById[scopedThreadKey(threadRef)];
                const status = resolveThreadStatusPill({
                  thread: {
                    ...thread,
                    lastVisitedAt: resolveThreadLastVisitedAt(
                      thread.lastVisitedAt,
                      localLastVisitedAt,
                    ),
                  },
                });
                return (
                  <DiscoveryListRow
                    action={status ? <ThreadStatusLabel status={status} /> : null}
                    description={formatRelativeTimeLabel(thread.updatedAt, undefined, messages)}
                    icon={<MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />}
                    key={`${thread.environmentId}:${thread.id}`}
                    onClick={() =>
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(threadRef),
                      })
                    }
                    title={thread.title || gt`New conversation`}
                  />
                );
              })}
            </DiscoveryList>
          )}
        </section>
      </div>
    </div>
  );
}
