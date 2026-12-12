import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type McpAppPagesApp,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { deepEqual, Link, useMatchRoute, useSearch } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AppWindowIcon, SlidersHorizontalIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { ManagedControl } from "../components/ManagedPolicy";
import { Button, InlineButton } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Skeleton } from "../components/ui/skeleton";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar";
import { Switch } from "../components/ui/switch";
import { useManagedPolicy } from "../state/managedPolicy";
import { useEnvironmentQuery } from "../state/query";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { formatAppHeading, formatAppPageTitle } from "./pageLabels";
import { mcpAppPages } from "./state";

const NO_HIDDEN_APPS: ReadonlyArray<string> = [];

/** Row-shaped placeholders while the pages server answers, which can take half a minute. */
function AppPagesSkeleton(): ReactNode {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading apps`}
      className="mt-0.5 ml-3 space-y-0.5 border-border border-l pl-2"
    >
      <div className="flex h-7 items-center px-2">
        <Skeleton shape="pill" className="h-2.5 w-3/5" />
      </div>
      <div className="flex h-7 items-center px-2">
        <Skeleton shape="pill" className="h-2.5 w-4/5" />
      </div>
      <div className="flex h-7 items-center px-2">
        <Skeleton shape="pill" className="h-2.5 w-1/2" />
      </div>
    </div>
  );
}

function AppPagesNotice(props: {
  readonly children: ReactNode;
  readonly onRetry?: () => void;
}): ReactNode {
  return (
    <p className="flex flex-wrap items-baseline gap-x-1.5 px-2 py-1 text-muted-foreground text-xs">
      <span>{props.children}</span>
      {props.onRetry === undefined ? null : (
        <InlineButton tone="muted" onClick={props.onRetry}>
          <T>Retry</T>
        </InlineButton>
      )}
    </p>
  );
}

/** Shows or hides each app of the pages server in the sidebar, through `mcpAppPages.hidden`. */
export function ManageAppsButton(props: {
  readonly environmentId: EnvironmentId;
  readonly server: string;
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly hidden: ReadonlyArray<string>;
}): ReactNode {
  const { environmentId, apps, hidden } = props;
  const gt = useGT();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const lockedReason = isManagedSettingPath(policy, "mcpAppPages.hidden")
    ? gt`Managed by ${{ organization: policy?.organization ?? "" }}.`
    : !canWriteSettings
      ? gt`This connection lacks permission to change settings on this environment.`
      : undefined;
  const setShown = (appId: string, shown: boolean) => {
    const others = hidden.filter((id) => id !== appId);
    void save({
      environmentId,
      input: { patch: { mcpAppPages: { hidden: shown ? others : [...others, appId] } } },
    });
  };
  return (
    <Popover>
      <PopoverTrigger
        render={<Button aria-label={gt`Manage apps`} size="icon-xs" variant="ghost" />}
      >
        <SlidersHorizontalIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup align="start" side="right" width="md" padding="compact">
        <div className="flex flex-col gap-1.5">
          <p className="font-semibold text-foreground text-xs">
            <T>
              Apps from <Var>{props.server}</Var>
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
                  {app.pages
                    .map((page) => formatAppPageTitle(page.title, page.pageTool))
                    .join(", ")}
                </span>
              </span>
              <ManagedControl reason={lockedReason}>
                <Switch
                  size="sm"
                  checked={!hidden.includes(app.id)}
                  disabled={lockedReason !== undefined}
                  onCheckedChange={(checked) => setShown(app.id, checked)}
                />
              </ManagedControl>
            </label>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function AppPagesGroup(props: {
  readonly catalogOnly?: boolean;
  readonly environmentId: EnvironmentId;
  readonly onNavigate: () => void;
}): ReactNode {
  const { environmentId } = props;
  useAtomValue(mcpAppPages.pagesChangedListener(environmentId));
  const query = useEnvironmentQuery(
    mcpAppPages.pages({ environmentId, input: props.catalogOnly ? { rowApps: [] } : {} }),
  );
  const state = query.data;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
  // Settings say whether pages are on before the server answers, so only a pages user sees loading.
  const configured = (settings?.mcpAppPages.server ?? "") !== "";
  if (state === null ? !configured : state._tag === "off") return null;

  const apps = state?._tag === "ready" ? state.apps : [];
  const isShown = (app: (typeof apps)[number]) => !hidden.includes(app.id);
  const shownApps = apps.filter(isShown);
  const shownEntryCount = shownApps.reduce(
    (count, app) => count + app.pages.filter((page) => page.sidebar).length + app.rows.length,
    0,
  );
  return (
    <SidebarGroup>
      <div className="flex items-center justify-between px-2 py-1">
        <h2 className="font-medium text-muted-foreground text-xs">
          <T>Apps</T>
        </h2>
        {state?._tag === "ready" && apps.length > 0 ? (
          <ManageAppsButton
            environmentId={environmentId}
            server={state.server}
            apps={apps}
            hidden={hidden}
          />
        ) : null}
      </div>
      {/* A retry keeps the failed answer until the new one lands, so it loads like the first ask. */}
      {(state === null && query.error === null) || (query.isPending && state?._tag !== "ready") ? (
        <AppPagesSkeleton />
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
        onNavigate={props.onNavigate}
        layout="grouped"
      />
    </SidebarGroup>
  );
}

/** App pages of the primary environment, or of the connected one in the hosted app. */
export function McpAppPagesSidebarGroup(props: {
  readonly catalogOnly?: boolean;
  readonly onNavigate: () => void;
}): ReactNode {
  const environmentId = useAtomValue(globalEnvironmentIdAtom);
  return environmentId === null ? null : <AppPagesGroup environmentId={environmentId} {...props} />;
}

export function useAppPageLink(environmentId: EnvironmentId) {
  const matchRoute = useMatchRoute();
  const { row, args } = useSearch({ strict: false });
  const canOpen = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    pageTool: string,
    onClick?: () => void,
    search?: { row?: string; args?: Readonly<Record<string, unknown>> },
  ) => {
    const params = { environmentId, pageTool };
    const to = "/$environmentId/pages/$pageTool";
    const isActive =
      (row ?? null) === (search?.row ?? null) &&
      matchRoute({ to, params }) !== false &&
      (!search || search.row !== undefined || deepEqual(args ?? {}, search.args ?? {}));
    return {
      isActive,
      disabled: !canOpen,
      ...(canOpen
        ? {
            render: (
              <Link to={to} params={params} {...(search ? { search } : {})} onClick={onClick} />
            ),
          }
        : {}),
    };
  };
}

export function AppPagesMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly apps: ReadonlyArray<McpAppPagesApp>;
  readonly onNavigate: () => void;
  readonly layout: "flat" | "grouped";
}) {
  const link = useAppPageLink(props.environmentId);
  const flat = props.layout === "flat";
  return (
    <SidebarMenu>
      {props.apps.map((app) => {
        const pages = app.pages.filter((page) => page.sidebar);
        const rows = app.rows.map((row) => (
          <SidebarMenuItem key={`${row.pageTool}:${row.id}`}>
            <SidebarMenuButton size="sm" {...link(row.pageTool, props.onNavigate, { row: row.id })}>
              {flat ? <AppWindowIcon className="size-4" /> : null}
              <span className="max-w-full shrink-0 truncate">{row.title}</span>
              {row.subtitle === undefined ? null : (
                <span className="min-w-0 flex-1 truncate text-right text-muted-foreground text-xs">
                  {row.subtitle}
                </span>
              )}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ));
        return (
          <Fragment key={app.id}>
            {pages.map((page) => (
              <SidebarMenuItem key={page.pageTool}>
                <SidebarMenuButton
                  size={flat ? "sm" : "default"}
                  {...link(page.pageTool, props.onNavigate, flat ? {} : undefined)}
                >
                  <AppWindowIcon className="size-4" />
                  <span className={flat ? "min-w-0 flex-1 truncate" : "flex-1 truncate"}>
                    {formatAppPageTitle(page.title, page.pageTool)}
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
            {!flat && rows.length > 0 && pages.length !== 1 ? (
              <div className="mt-1 flex items-center gap-2 px-2 py-1 text-muted-foreground text-xs font-medium">
                <AppWindowIcon className="size-3.5 shrink-0" />
                <span className="truncate">{formatAppHeading(app.id)}</span>
              </div>
            ) : null}
            {flat || rows.length === 0 ? (
              rows
            ) : (
              <div className="mt-0.5 ml-3 space-y-0.5 border-border border-l pl-2">{rows}</div>
            )}
          </Fragment>
        );
      })}
    </SidebarMenu>
  );
}
