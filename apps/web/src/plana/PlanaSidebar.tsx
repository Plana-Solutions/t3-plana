import {
  scopeProjectRef,
  scopedProjectKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  ProjectId,
  isManagedClientSettingPath,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import {
  AppWindowIcon,
  ArrowLeftIcon,
  Building2Icon,
  ChevronsUpDownIcon,
  LayoutDashboardIcon,
  PlusIcon,
  RefreshCwIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Separator } from "../components/ui/separator";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { Switch } from "../components/ui/switch";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { useVisibleThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { globalManagedPolicyAtom } from "../state/server";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  isThreadRoutePathname,
} from "../threadRoutes";
import { usePrimaryUiSurfaces } from "../uiSurfaces";
import { PlanaLogo } from "./PlanaLogo";
import { PlanaThreadRow } from "./PlanaThreadRow";
import { populatedDraftIds } from "./planaDrafts";
import { useActiveProperty } from "./useActiveProperty";
import { useOpenPropertyOverview } from "./useOpenPropertyOverview";
import {
  clearActiveWorkspaceMcpItem,
  fetchWorkspaceMcpApps,
  setActiveWorkspaceMcpItem,
  useWorkspaceMcpAppsState,
  type WorkspaceMcpAppPage,
  type WorkspaceMcpAppSidebarItem,
} from "./workspaceMcpApps";

function SectionHeader({
  title,
  addLabel,
  onAdd,
}: {
  title: string;
  addLabel?: string;
  onAdd?: () => void;
}): ReactNode {
  return (
    <div className="flex items-center justify-between px-2 py-1">
      <h2 className="text-xs font-medium text-muted-foreground">{title}</h2>
      {onAdd && addLabel ? (
        <Button aria-label={addLabel} onClick={onAdd} size="icon-xs" type="button" variant="ghost">
          <PlusIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

const CONVERSATION_ROW_LIMIT = 20;
const OLDER_SETTLED_PAGE_COUNT = 25;

type SidebarThread = ReturnType<typeof useVisibleThreadShells>[number];

function olderSettledScopesForKeys(
  projectKeys: ReadonlySet<string>,
): ReadonlyArray<OlderSettledScope> {
  const byEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const key of projectKeys) {
    const separator = key.indexOf(":");
    if (separator <= 0) continue;
    const environmentId = EnvironmentId.make(key.slice(0, separator));
    const projectId = ProjectId.make(key.slice(separator + 1));
    const list = byEnvironment.get(environmentId) ?? [];
    list.push(projectId);
    byEnvironment.set(environmentId, list);
  }
  return [...byEnvironment.entries()].map(([environmentId, projectIds]) => ({
    environmentId,
    projectIds,
  }));
}

function DraftRow({
  draftId,
  active,
  onOpen,
}: {
  draftId: DraftId;
  active: boolean;
  onOpen: (draftId: DraftId) => void;
}): ReactNode {
  const gt = useGT();
  const prompt = useComposerDraftStore((store) => store.draftsByThreadKey[draftId]?.prompt ?? "");
  const title = prompt.trim().split("\n")[0] || gt`Draft`;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} onClick={() => onOpen(draftId)}>
        <SquarePenIcon className="size-4" />
        <span className="flex-1 truncate">{title}</span>
        <Badge size="sm" variant="outline">
          <T>Draft</T>
        </Badge>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ConversationList({
  threads,
  draftIds,
  project,
  projectCwd,
  olderScopes,
  pathname,
  emptyLabel,
  onOpenThread,
  onOpenDraft,
}: {
  threads: ReadonlyArray<SidebarThread>;
  draftIds: ReadonlyArray<DraftId>;
  project: EnvironmentProject | null;
  projectCwd: string | null;
  olderScopes: ReadonlyArray<OlderSettledScope>;
  pathname: string;
  emptyLabel?: string;
  onOpenThread: (ref: ScopedThreadRef) => void;
  onOpenDraft: (draftId: DraftId) => void;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [expandedLimit, setExpandedLimit] = useState(
    CONVERSATION_ROW_LIMIT + OLDER_SETTLED_PAGE_COUNT,
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderScopes,
    expanded,
    visibleCount: expanded ? expandedLimit : 0,
  });
  const settledThreads = threads.filter((thread) => thread.settledOverride === "settled");
  const listedSettledThreads = settledThreads.filter(olderSettledShelf.isListed);
  useOlderSettledShelfGrowth(olderSettledShelf, listedSettledThreads);

  const unloadedOlderCount = olderSettledShelf.unloadedCount(threads);
  const totalCount = threads.length + unloadedOlderCount;

  if (totalCount === 0 && draftIds.length === 0) {
    return emptyLabel ? (
      <p className="px-2 py-1 text-xs text-muted-foreground">{emptyLabel}</p>
    ) : null;
  }

  const expandedThreads = threads.filter(
    (thread) => thread.settledOverride !== "settled" || olderSettledShelf.isListed(thread),
  );
  const visibleThreads = expanded
    ? expandedThreads.slice(0, expandedLimit)
    : threads.slice(0, CONVERSATION_ROW_LIMIT);
  const hasMoreToShow =
    expanded &&
    (expandedThreads.length > visibleThreads.length ||
      unloadedOlderCount > 0 ||
      olderSettledShelf.loading);

  return (
    <>
      {draftIds.map((draftId) => (
        <DraftRow
          active={pathname === `/draft/${draftId}`}
          draftId={draftId}
          key={draftId}
          onOpen={onOpenDraft}
        />
      ))}
      {visibleThreads.map((thread) => {
        const ref = scopeThreadRef(thread.environmentId, thread.id);
        return (
          <PlanaThreadRow
            isActive={isThreadRoutePathname(pathname, ref)}
            key={`${thread.environmentId}:${thread.id}`}
            onOpen={() => onOpenThread(ref)}
            project={project}
            projectCwd={projectCwd}
            thread={thread}
          />
        );
      })}
      {hasMoreToShow ? (
        <SidebarMenuItem>
          <SidebarMenuButton
            disabled={olderSettledShelf.loading}
            onClick={() => setExpandedLimit((current) => current + OLDER_SETTLED_PAGE_COUNT)}
          >
            <span className="flex-1 truncate text-muted-foreground">
              {olderSettledShelf.loading ? <T>Loading…</T> : <T>Show more</T>}
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : null}
      {totalCount > CONVERSATION_ROW_LIMIT ? (
        <SidebarMenuItem>
          <SidebarMenuButton
            onClick={() => {
              if (expanded) {
                setExpanded(false);
                setExpandedLimit(CONVERSATION_ROW_LIMIT + OLDER_SETTLED_PAGE_COUNT);
              } else {
                setExpanded(true);
              }
            }}
          >
            <span className="flex-1 truncate text-muted-foreground">
              {expanded ? (
                <T>Show fewer</T>
              ) : (
                <T>
                  Show all (<Var>{totalCount}</Var>)
                </T>
              )}
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : null}
    </>
  );
}

export function PlanaSidebar(): ReactNode {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { activeProperty, activePropertyRef, isPropertyOverview, properties, scratchProjectKeys } =
    useActiveProperty();
  const threads = useVisibleThreadShells();
  const handleNewThread = useNewThreadHandler();
  const threadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const devVisible = usePrimaryUiSurfaces().visible("dev");
  const openOverview = useOpenPropertyOverview();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const scratchTargetEnvironmentId = scratchEnvironmentId(primaryEnvironmentId);

  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  const openPortfolio = () => {
    closeMobileSidebar();
    void navigate({ to: "/" });
  };

  const openPropertyOverview = (project: EnvironmentProject) => {
    closeMobileSidebar();
    openOverview(project);
  };

  const startNewPropertyThread = () => {
    closeMobileSidebar();
    if (activePropertyRef) {
      void handleNewThread(activePropertyRef);
    } else {
      void navigate({ to: "/" });
    }
  };

  const startGeneralConversation = () => {
    closeMobileSidebar();
    if (scratchTargetEnvironmentId !== null) {
      void startScratchThread(scratchTargetEnvironmentId);
    }
  };

  const openThread = (ref: ScopedThreadRef) => {
    closeMobileSidebar();
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  const propertyThreads = activeProperty
    ? sortThreads(
        threads.filter(
          (thread) =>
            thread.environmentId === activeProperty.environmentId &&
            thread.projectId === activeProperty.id,
        ),
        threadSortOrder,
      )
    : [];

  const generalThreads =
    activeProperty === null
      ? sortThreads(
          threads.filter((thread) =>
            scratchProjectKeys.has(
              scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
            ),
          ),
          threadSortOrder,
        )
      : [];

  const draftProjectKeys = activeProperty
    ? new Set([scopedProjectKey(scopeProjectRef(activeProperty.environmentId, activeProperty.id))])
    : scratchProjectKeys;
  const draftIds = useComposerDraftStore(
    useShallow((store) => populatedDraftIds(store, draftProjectKeys)),
  );
  const olderScopes = olderSettledScopesForKeys(draftProjectKeys);

  const openDraft = (draftId: DraftId) => {
    closeMobileSidebar();
    void navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draftId) });
  };

  const isPortfolioHome = pathname === "/";
  const activeMcpSlugMatch = /^\/pages\/([^/]+)/.exec(pathname);
  const activeMcpSlug = activeMcpSlugMatch?.[1] ? decodeURIComponent(activeMcpSlugMatch[1]) : null;
  const mcpApps = useWorkspaceMcpAppsState();
  const hiddenApps = useClientSettings((settings) => settings.planaHiddenApps);
  const hiddenAppsLocked = isManagedClientSettingPath(
    useAtomValue(globalManagedPolicyAtom),
    "planaHiddenApps",
  );
  const visibleMcpApps = mcpApps.pages.filter((page) => !hiddenApps.includes(page.slug));
  const setMcpAppVisible = (slug: string, visible: boolean) => {
    const others = hiddenApps.filter((hidden) => hidden !== slug);
    void updateClientSettings({ planaHiddenApps: visible ? others : [...others, slug] });
  };

  const openMcpApp = (page: WorkspaceMcpAppPage) => {
    closeMobileSidebar();
    clearActiveWorkspaceMcpItem();
    void navigate({ to: "/pages/$slug", params: { slug: page.slug } });
  };

  const openMcpAppItem = (page: WorkspaceMcpAppPage, item: WorkspaceMcpAppSidebarItem) => {
    closeMobileSidebar();
    setActiveWorkspaceMcpItem(page.slug, item);
    void navigate({ to: "/pages/$slug", params: { slug: page.slug } });
  };
  const listedDraftActive = draftIds.some((draftId) => pathname === `/draft/${draftId}`);
  const activePropertyKey = activeProperty
    ? scopedProjectKey(scopeProjectRef(activeProperty.environmentId, activeProperty.id))
    : null;

  return (
    <>
      <div className="relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3">
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            variant="ghost"
            className="relative top-auto translate-y-0"
            aria-label={gt`Toggle main sidebar`}
          />
        </div>
        <div className="relative z-10 flex h-8 min-w-0 flex-1 items-center md:ml-[var(--workspace-titlebar-content-left)]">
          <Button
            aria-label={gt`Plana, all properties`}
            onClick={openPortfolio}
            size="sm"
            type="button"
            variant="ghost"
          >
            <PlanaLogo className="h-4 w-auto shrink-0 text-foreground" />
          </Button>
        </div>
      </div>

      {activeProperty ? (
        <>
          <div className="flex flex-col gap-1 px-2 pb-2">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton onClick={openPortfolio}>
                  <ArrowLeftIcon className="size-4" />
                  <span className="flex-1 truncate">
                    <T>All properties</T>
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>

            <Select
              onValueChange={(value) => {
                const next = properties.find(
                  (project) =>
                    scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === value,
                );
                if (next) openPropertyOverview(next);
              }}
              value={scopedProjectKey(
                scopeProjectRef(activeProperty.environmentId, activeProperty.id),
              )}
            >
              <SelectTrigger
                aria-label={gt`Switch property`}
                className="w-full"
                icon={<ChevronsUpDownIcon className="size-4" />}
                variant="ghost"
              >
                <SelectValue>
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate text-sm font-medium text-foreground">
                      {activeProperty.title}
                    </span>
                    {devVisible ? (
                      <span className="truncate text-xs text-muted-foreground">
                        {activeProperty.workspaceRoot}
                      </span>
                    ) : null}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {properties.map((project) => {
                  const key = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
                  return (
                    <SelectItem key={key} value={key}>
                      {project.title}
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>

            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={isPropertyOverview && !listedDraftActive}
                  onClick={() => openPropertyOverview(activeProperty)}
                >
                  <LayoutDashboardIcon className="size-4" />
                  <span className="flex-1 truncate">
                    <T>Overview</T>
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </div>

          <div className="px-2">
            <Separator />
          </div>

          <SidebarContent>
            <SidebarGroup>
              <SectionHeader
                addLabel={gt`New conversation`}
                onAdd={startNewPropertyThread}
                title={gt`Conversations`}
              />
              <SidebarMenu>
                <ConversationList
                  draftIds={draftIds}
                  emptyLabel={gt`No conversations yet`}
                  key={activePropertyKey}
                  olderScopes={olderScopes}
                  onOpenDraft={openDraft}
                  onOpenThread={openThread}
                  pathname={pathname}
                  project={activeProperty}
                  projectCwd={activeProperty.workspaceRoot}
                  threads={propertyThreads}
                />
              </SidebarMenu>
            </SidebarGroup>
          </SidebarContent>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-1 px-2 pb-2">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton isActive={isPortfolioHome} onClick={openPortfolio}>
                  <Building2Icon className="size-4" />
                  <span className="flex-1 truncate">
                    <T>Properties</T>
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              {scratchTargetEnvironmentId !== null ? (
                <SidebarMenuItem>
                  <SidebarMenuButton
                    isActive={pathname.startsWith("/draft/") && !listedDraftActive}
                    onClick={startGeneralConversation}
                  >
                    <SquarePenIcon className="size-4" />
                    <span className="flex-1 truncate">
                      <T>New conversation</T>
                    </span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ) : null}
            </SidebarMenu>
          </div>

          <div className="px-2">
            <Separator />
          </div>

          <SidebarContent>
            {mcpApps.pages.length > 0 ? (
              <SidebarGroup>
                <div className="flex items-center justify-between px-2 py-1">
                  <h2 className="text-xs font-medium text-muted-foreground">
                    <T>Apps</T>
                  </h2>
                  <Popover>
                    <PopoverTrigger render={<Button size="xs" type="button" variant="ghost" />}>
                      <SlidersHorizontalIcon className="size-3" />
                      <T>Manage</T>
                    </PopoverTrigger>
                    <PopoverPopup align="start" side="right" width="md" padding="compact">
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
                          <div>
                            <div className="text-xs font-semibold text-foreground">
                              <T>Manage apps</T>
                            </div>
                            <div className="text-2xs text-muted-foreground">
                              <T>Available in this workspace</T>
                            </div>
                          </div>
                          <Button
                            aria-label={gt`Refresh apps`}
                            onClick={() => void fetchWorkspaceMcpApps(true)}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <RefreshCwIcon
                              className={`size-3.5 ${mcpApps.loading ? "animate-spin" : ""}`}
                            />
                          </Button>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          {mcpApps.pages.map((page) => {
                            const visible = !hiddenApps.includes(page.slug);
                            return (
                              <label
                                key={page.slug}
                                className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-muted/60"
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  {page.icon === "building-2" ? (
                                    <Building2Icon className="size-4 shrink-0 text-muted-foreground" />
                                  ) : (
                                    <AppWindowIcon className="size-4 shrink-0 text-muted-foreground" />
                                  )}
                                  <span className="min-w-0">
                                    <span className="block truncate text-xs font-medium text-foreground">
                                      {page.label}
                                    </span>
                                    <span className="block truncate font-mono text-3xs text-muted-foreground">
                                      {page.uri}
                                    </span>
                                  </span>
                                </span>
                                <Switch
                                  size="sm"
                                  checked={visible}
                                  disabled={hiddenAppsLocked}
                                  onCheckedChange={(checked) =>
                                    setMcpAppVisible(page.slug, checked)
                                  }
                                />
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    </PopoverPopup>
                  </Popover>
                </div>
                <SidebarMenu>
                  {visibleMcpApps.map((page) => {
                    const items = page.hasSidebarItems
                      ? (mcpApps.sidebarItemsBySlug[page.slug] ?? [])
                      : [];
                    return (
                      <div key={page.slug}>
                        <SidebarMenuItem>
                          <SidebarMenuButton
                            isActive={activeMcpSlug === page.slug && mcpApps.activeItem === null}
                            onClick={() => openMcpApp(page)}
                          >
                            {page.icon === "building-2" ? (
                              <Building2Icon className="size-4" />
                            ) : (
                              <AppWindowIcon className="size-4" />
                            )}
                            <span className="flex-1 truncate">{page.label}</span>
                            {page.badge ? (
                              <Badge size="sm" variant="secondary">
                                {page.badge}
                              </Badge>
                            ) : null}
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                        {items.length > 0 ? (
                          <div className="ml-3 mt-0.5 space-y-0.5 border-l border-border pl-2">
                            {items.map((item) => {
                              const isSelected =
                                activeMcpSlug === page.slug &&
                                mcpApps.activeItem?.appSlug === page.slug &&
                                mcpApps.activeItem?.id === item.id;
                              return (
                                <SidebarMenuItem key={item.id}>
                                  <SidebarMenuButton
                                    isActive={isSelected}
                                    onClick={() => openMcpAppItem(page, item)}
                                    size="sm"
                                  >
                                    <span className="flex-1 truncate">{item.label}</span>
                                    {item.badge ? (
                                      <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">
                                        {item.badge}
                                      </span>
                                    ) : null}
                                  </SidebarMenuButton>
                                </SidebarMenuItem>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroup>
            ) : null}

            {properties.length > 0 ? (
              <SidebarGroup>
                <SectionHeader title={gt`Properties`} />
                <SidebarMenu>
                  {properties.map((project) => {
                    const key = scopedProjectKey(
                      scopeProjectRef(project.environmentId, project.id),
                    );
                    return (
                      <SidebarMenuItem key={key}>
                        <SidebarMenuButton onClick={() => openPropertyOverview(project)}>
                          <Building2Icon className="size-4" />
                          <span className="flex-1 truncate">{project.title}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroup>
            ) : null}

            {generalThreads.length > 0 || draftIds.length > 0 ? (
              <SidebarGroup>
                <SectionHeader
                  {...(scratchTargetEnvironmentId !== null
                    ? { addLabel: gt`New conversation`, onAdd: startGeneralConversation }
                    : {})}
                  title={gt`Conversations`}
                />
                <SidebarMenu>
                  <ConversationList
                    draftIds={draftIds}
                    olderScopes={olderScopes}
                    onOpenDraft={openDraft}
                    onOpenThread={openThread}
                    pathname={pathname}
                    project={null}
                    projectCwd={null}
                    threads={generalThreads}
                  />
                </SidebarMenu>
              </SidebarGroup>
            ) : null}
          </SidebarContent>
        </>
      )}

      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={pathname.startsWith("/settings")}
              onClick={closeMobileSidebar}
              render={<Link to="/settings/general" />}
            >
              <SettingsIcon className="size-4" />
              <span>
                <T>Settings</T>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </>
  );
}
