import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type McpAppPageRow,
  type McpAppPagesApp,
} from "@t3tools/contracts";
import { deepEqual, Link, useMatch } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AppWindowIcon, PlusIcon, SlidersHorizontalIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { ManagedControl } from "../components/ManagedPolicy";
import { SidebarSection } from "../components/sidebar/SidebarSection";
import { Button, InlineButton } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { Skeleton } from "../components/ui/skeleton";
import { Switch } from "../components/ui/switch";
import { useManagedPolicy } from "../state/managedPolicy";
import { useEnvironmentQuery } from "../state/query";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { formatAppHeading, formatAppPageTitle } from "./pageLabels";
import { preloadMcpAppPageView } from "./preload";
import { mcpAppPages } from "./state";
import { appAtomRegistry } from "../rpc/atomRegistry";

const NO_HIDDEN_APPS: ReadonlyArray<string> = [];

function AppPagesNotice({
  children,
  onRetry,
}: {
  readonly children: ReactNode;
  readonly onRetry?: () => void;
}): ReactNode {
  return (
    <p className="flex flex-wrap items-baseline gap-x-1.5 px-2 py-1 text-muted-foreground text-xs">
      <span>{children}</span>
      {onRetry ? (
        <InlineButton tone="muted" onClick={onRetry}>
          <T>Retry</T>
        </InlineButton>
      ) : null}
    </p>
  );
}

export function ManageAppsButton({
  restoreOnly = false,
  environmentId,
  server,
  apps,
  hidden,
}: {
  readonly restoreOnly?: boolean;
  readonly environmentId: EnvironmentId;
  readonly server: string;
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly hidden: ReadonlyArray<string>;
}): ReactNode {
  const gt = useGT();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const lockedReason = isManagedSettingPath(policy, "mcpAppPages.hidden")
    ? gt`Managed by ${{ organization: policy?.organization ?? "" }}.`
    : !canWriteSettings
      ? gt`This connection lacks permission to change settings on this environment.`
      : undefined;
  if (restoreOnly && !apps.some((app) => hidden.includes(app.id))) return null;
  return (
    <Popover>
      <PopoverTrigger
        render={
          restoreOnly ? <SidebarMenuButton size="sm" /> : <Button size="icon-xs" variant="ghost" />
        }
        aria-label={gt`Manage apps`}
      >
        <SlidersHorizontalIcon className="size-3.5" />
        {restoreOnly && gt`Manage apps`}
      </PopoverTrigger>
      <PopoverPopup align="start" side="right" width="md" padding="compact">
        <div className="flex flex-col gap-1.5">
          <p className="font-semibold text-foreground text-xs">
            <T>
              Apps from <Var>{server}</Var>
            </T>
          </p>
          {apps.map((app) => (
            <label
              key={app.id}
              className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-muted/60"
            >
              <span className="min-w-0">
                <span className="block truncate font-medium text-foreground text-xs">
                  {formatAppHeading(app.id)}
                </span>
                <span className="block truncate text-muted-foreground text-xs">
                  {app.pages.map((p) => formatAppPageTitle(p.title, p.pageTool)).join(", ")}
                </span>
              </span>
              <ManagedControl reason={lockedReason}>
                <Switch
                  size="sm"
                  checked={!hidden.includes(app.id)}
                  disabled={lockedReason !== undefined}
                  onCheckedChange={(shown) => {
                    const others = hidden.filter((id) => id !== app.id);
                    void save({
                      environmentId,
                      input: {
                        patch: { mcpAppPages: { hidden: shown ? others : [...others, app.id] } },
                      },
                    });
                  }}
                />
              </ManagedControl>
            </label>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function AppPagesGroup({
  catalogOnly,
  hideManageApps,
  environmentId,
  onNavigate,
}: {
  readonly catalogOnly?: boolean;
  readonly hideManageApps?: boolean;
  readonly environmentId: EnvironmentId;
  readonly onNavigate: () => void;
}): ReactNode {
  const gt = useGT();
  useAtomValue(mcpAppPages.pagesChangedListener(environmentId));
  const query = useEnvironmentQuery(
    mcpAppPages.pages({ environmentId, input: catalogOnly ? { rowApps: [] } : {} }),
  );
  const state = query.data;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
  if (state === null ? !(settings?.mcpAppPages.server ?? "") : state._tag === "off") return null;

  const apps = state?._tag === "ready" ? state.apps : [];
  const shownApps = apps.filter((app) => !hidden.includes(app.id));
  const shownEntryCount = shownApps.reduce(
    (count, app) => count + app.pages.filter((page) => page.sidebar).length + app.rows.length,
    0,
  );
  const loading =
    (state === null && query.error === null) || (query.isPending && state?._tag !== "ready");

  const manageApps =
    state?._tag === "ready" && apps.length > 0 ? (
      <ManageAppsButton
        restoreOnly={hideManageApps === true}
        environmentId={environmentId}
        server={state.server}
        apps={apps}
        hidden={hidden}
      />
    ) : null;
  return (
    <SidebarSection section="apps" title={<T>Apps</T>} action={hideManageApps ? null : manageApps}>
      {hideManageApps && manageApps}
      {loading ? (
        <div
          role="status"
          aria-label={gt`Loading apps`}
          className="mt-0.5 ml-3 space-y-0.5 border-border border-l pl-2"
        >
          {["w-3/5", "w-4/5", "w-1/2"].map((width) => (
            <div key={width} className="flex h-7 items-center px-2">
              <div className={width}>
                <Skeleton shape="pill" className="h-2.5 w-full" />
              </div>
            </div>
          ))}
        </div>
      ) : state === null ? (
        <AppPagesNotice onRetry={query.refresh}>
          <T>Apps could not be loaded.</T>
        </AppPagesNotice>
      ) : state._tag === "denied" ? (
        <AppPagesNotice onRetry={query.refresh}>
          <T>
            <Var>{state.server}</Var> refused access.
          </T>
        </AppPagesNotice>
      ) : state._tag === "unreachable" ? (
        <AppPagesNotice onRetry={query.refresh}>
          <T>
            <Var>{state.server}</Var> could not be reached.
          </T>
        </AppPagesNotice>
      ) : state._tag !== "ready" || shownEntryCount > 0 ? null : (
        <AppPagesNotice>
          {apps.length > 0 && shownApps.length === 0 ? (
            <T>All apps are hidden.</T>
          ) : (
            <T>
              <Var>{state.server}</Var> has no pages yet.
            </T>
          )}
        </AppPagesNotice>
      )}
      <AppPagesMenu
        apps={shownApps}
        environmentId={environmentId}
        onNavigate={onNavigate}
        layout="grouped"
      />
    </SidebarSection>
  );
}

export function McpAppPagesSidebarGroup(props: {
  readonly catalogOnly?: boolean;
  readonly hideManageApps?: boolean;
  readonly onNavigate: () => void;
}): ReactNode {
  const environmentId = useAtomValue(globalEnvironmentIdAtom);
  return environmentId === null ? null : <AppPagesGroup environmentId={environmentId} {...props} />;
}

export function useAppPageLink(environmentId: EnvironmentId) {
  const activePageArgs = useActiveAppPageArgs(environmentId);
  const canOpen = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    pageTool: string,
    onClick?: () => void,
    search?: { row?: string; args?: Readonly<Record<string, unknown>> },
  ) => {
    const params = { environmentId, pageTool };
    const to = "/$environmentId/pages/$pageTool";
    const activeArgs = activePageArgs(pageTool, search?.row);
    const isActive =
      activeArgs !== null &&
      (!search || search.row !== undefined || deepEqual(activeArgs, search.args ?? {}));
    return {
      isActive,
      disabled: !canOpen,
      ...(canOpen
        ? {
            render: (
              <Link
                to={to}
                params={params}
                preload="intent"
                {...(search ? { search } : {})}
                onClick={onClick}
              />
            ),
          }
        : {}),
    };
  };
}

export function useActiveAppPageArgs(environmentId: EnvironmentId) {
  const page = useMatch({ from: "/_chat/$environmentId/pages/$pageTool", shouldThrow: false });
  return (pageTool: string, row?: string) =>
    page?.params.environmentId === environmentId &&
    page.params.pageTool === pageTool &&
    (page.search.row ?? null) === (row ?? null)
      ? (page.search.args ?? {})
      : null;
}

export function prefetchAppPage(
  readOnly: boolean | undefined,
  input: Parameters<typeof mcpAppPages.prefetchPage>[1],
) {
  preloadMcpAppPageView();
  if (readOnly) mcpAppPages.prefetchPage(appAtomRegistry, input);
}

export function AppPagesMenu({
  environmentId,
  apps,
  onNavigate,
  layout,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly onNavigate: () => void;
  readonly children?: ReactNode;
  readonly layout: "flat" | "grouped";
}) {
  const link = useAppPageLink(environmentId);
  const flat = layout === "flat";
  return (
    <SidebarMenu>
      {apps.map((app) => {
        const readOnlyPages = new Set(
          app.pages.filter((page) => page.readOnly === true).map((page) => page.pageTool),
        );
        const pages = app.pages.filter((page) => page.sidebar);
        const groups = new Map<string | undefined, McpAppPageRow[]>();
        for (const row of app.rows) {
          const group = groups.get(row.collection);
          if (group) group.push(row);
          else groups.set(row.collection, [row]);
        }
        const appHeading = formatAppHeading(app.id);
        const showAppHeading = !flat && pages.length !== 1 && groups.size > 0;
        const rows = Array.from(groups, ([collection, entries]) => {
          const items = entries.map((row) => {
            const target = link(row.pageTool, onNavigate, { row: row.id });
            const prefetch = () => {
              if (target.disabled || target.isActive) return;
              prefetchAppPage(row.action !== "create" && readOnlyPages.has(row.pageTool), {
                environmentId,
                pageTool: row.pageTool,
                rowId: row.id,
                arguments: row.arguments,
              });
            };
            return (
              <SidebarMenuItem key={`${row.pageTool}:${row.id}`}>
                <SidebarMenuButton
                  size="sm"
                  {...target}
                  onFocus={prefetch}
                  onPointerEnter={prefetch}
                >
                  {row.action === "create" ? (
                    <PlusIcon className="size-4" />
                  ) : flat ? (
                    <AppWindowIcon className="size-4" />
                  ) : null}
                  <span className="max-w-full shrink-0 truncate">{row.title}</span>
                  {row.subtitle === undefined ? null : (
                    <span className="min-w-0 flex-1 truncate text-right text-muted-foreground text-xs">
                      {row.subtitle}
                    </span>
                  )}
                </SidebarMenuButton>
              </SidebarMenuItem>
            );
          });
          if (!collection || (showAppHeading && collection === appHeading && groups.size === 1)) {
            return <Fragment key={collection ?? ""}>{items}</Fragment>;
          }
          return (
            <SidebarSection
              key={collection}
              nested
              section={`collection:${app.id}:${collection}`}
              title={collection}
            >
              {items}
            </SidebarSection>
          );
        });
        const content =
          flat || rows.length === 0 ? (
            rows
          ) : (
            <SidebarMenuItem>
              <div className="mt-0.5 ms-3 border-border border-s ps-2">
                <SidebarMenu>{rows}</SidebarMenu>
              </div>
            </SidebarMenuItem>
          );
        return (
          <Fragment key={app.id}>
            {pages.map((page) => {
              const target = link(page.pageTool, onNavigate, flat ? {} : undefined);
              const prefetch = () => {
                if (target.disabled || target.isActive) return;
                prefetchAppPage(page.readOnly, { environmentId, pageTool: page.pageTool });
              };
              return (
                <SidebarMenuItem key={page.pageTool}>
                  <SidebarMenuButton
                    size={flat ? "sm" : "default"}
                    {...target}
                    onFocus={prefetch}
                    onPointerEnter={prefetch}
                  >
                    <AppWindowIcon className="size-4" />
                    <span className={flat ? "min-w-0 flex-1 truncate" : "flex-1 truncate"}>
                      {formatAppPageTitle(page.title, page.pageTool)}
                    </span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            })}
            {showAppHeading ? (
              <SidebarSection nested section={`app:${app.id}`} title={appHeading}>
                {content}
              </SidebarSection>
            ) : (
              content
            )}
          </Fragment>
        );
      })}
      {children}
    </SidebarMenu>
  );
}
