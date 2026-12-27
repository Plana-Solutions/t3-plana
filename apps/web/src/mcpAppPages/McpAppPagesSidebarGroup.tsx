import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type McpAppPageRow,
  type McpAppPagesApp,
} from "@t3tools/contracts";
import { deepEqual, Link, useMatchRoute, useSearch } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AppWindowIcon, PlusIcon, SlidersHorizontalIcon } from "lucide-react";
import { Fragment, type ComponentProps, type ReactNode } from "react";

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
import { sidebarCatalog } from "./pageLinks";
import { formatAppHeading, formatAppPageTitle } from "./pageLabels";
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

type Catalog = ReturnType<typeof sidebarCatalog>;

function ManageAppsButton({ environmentId, server, apps, hidden }: Catalog): ReactNode {
  const gt = useGT();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const lockedReason = isManagedSettingPath(policy, "mcpAppPages.hidden")
    ? gt`Managed by ${{ organization: policy?.organization ?? "" }}.`
    : !canWriteSettings
      ? gt`This connection lacks permission to change settings on this environment.`
      : undefined;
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
  environmentId,
  onNavigate,
}: {
  readonly catalogOnly?: boolean;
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

  if (state?._tag === "ready") {
    return (
      <AppPagesSection
        catalog={sidebarCatalog(environmentId, state, hidden)}
        onNavigate={onNavigate}
      />
    );
  }
  const loading = (state === null && query.error === null) || query.isPending;
  return (
    <SidebarSection section="apps" title={<T>Apps</T>}>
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
      ) : null}
    </SidebarSection>
  );
}

export function McpAppPagesSidebarGroup(props: {
  readonly catalogOnly?: boolean;
  readonly onNavigate: () => void;
}): ReactNode {
  const environmentId = useAtomValue(globalEnvironmentIdAtom);
  return environmentId === null ? null : <AppPagesGroup environmentId={environmentId} {...props} />;
}

type PageSearch = { row?: string; args?: Readonly<Record<string, unknown>> };

export function appPageLinkProps(
  environmentId: EnvironmentId,
  pageTool: string,
  search: PageSearch | undefined,
  readOnly: boolean | undefined,
  pageArgs?: Readonly<Record<string, unknown>>,
) {
  const prefetch = () =>
    prefetchAppPage(readOnly, {
      environmentId,
      pageTool,
      rowId: search?.row ?? null,
      arguments: pageArgs ?? search?.args ?? {},
    });
  return {
    to: "/$environmentId/pages/$pageTool" as const,
    params: { environmentId, pageTool },
    preload: "intent" as const,
    ...(search && { search }),
    onFocus: prefetch,
    onPointerEnter: prefetch,
  };
}

export function useAppPageLink(environmentId: EnvironmentId) {
  const matchRoute = useMatchRoute();
  const { row, args } = useSearch({ strict: false });
  const canOpen = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    pageTool: string,
    onClick: (() => void) | undefined,
    search: PageSearch | undefined,
    readOnly: boolean | undefined,
    pageArgs?: Readonly<Record<string, unknown>>,
  ) => {
    const { onFocus, onPointerEnter, ...link } = appPageLinkProps(
      environmentId,
      pageTool,
      search,
      readOnly,
      pageArgs,
    );
    const isActive =
      (row ?? null) === (search?.row ?? null) &&
      matchRoute({ to: link.to, params: link.params }) !== false &&
      (!search || search.row !== undefined || deepEqual(args ?? {}, search.args ?? {}));
    if (!canOpen) return { isActive, disabled: true };
    return {
      isActive,
      disabled: false,
      ...(!isActive && { onFocus, onPointerEnter }),
      render: <Link {...link} onClick={onClick} />,
    };
  };
}

export function prefetchAppPage(
  readOnly: boolean | undefined,
  input: Parameters<typeof mcpAppPages.prefetchPage>[1],
) {
  void import("./McpAppPageView").catch(() => undefined);
  void import("../plana/renderPageMarkdown").catch(() => undefined);
  void import("../plana/ProjectFilePreview").catch(() => undefined);
  if (readOnly) mcpAppPages.prefetchPage(appAtomRegistry, input);
}

export function AppPageButton({
  target,
  label,
  detail,
  icon,
  size = "sm",
}: {
  readonly target: ComponentProps<typeof SidebarMenuButton>;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly icon?: ReactNode;
  readonly size?: "sm" | "default";
}) {
  return (
    <SidebarMenuButton size={size} {...target}>
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {detail === undefined ? null : (
        <span className="max-w-[45%] truncate text-muted-foreground text-xs">{detail}</span>
      )}
    </SidebarMenuButton>
  );
}

interface AppPagesSectionProps {
  readonly catalog: Catalog;
  readonly onNavigate: () => void;
  readonly filterApp?: (app: McpAppPagesApp) => McpAppPagesApp;
  readonly children?: ReactNode;
}

export function AppPagesSection(props: AppPagesSectionProps) {
  return (
    <SidebarSection
      section="apps"
      title={<T>Apps</T>}
      action={props.catalog.apps.length > 0 && <ManageAppsButton {...props.catalog} />}
    >
      <AppPagesMenu {...props} />
    </SidebarSection>
  );
}

function AppPagesMenu({ catalog, onNavigate, filterApp, children }: AppPagesSectionProps) {
  const { environmentId, server, shown, rowApps } = catalog;
  const link = useAppPageLink(environmentId);
  const flat = filterApp !== undefined;
  const {
    data: detail,
    error,
    refresh,
  } = useEnvironmentQuery(
    rowApps?.length ? mcpAppPages.pages({ environmentId, input: { rowApps } }) : null,
  );
  const apps = shown.map((entry) => {
    const rows =
      rowApps?.includes(entry.id) && detail?._tag === "ready" && detail.server === server
        ? detail.apps.find((other) => other.id === entry.id)?.rows
        : undefined;
    const app = rows ? { ...entry, rows } : entry;
    return filterApp ? filterApp(app) : app;
  });
  const hasEntries = apps.some((app) => app.rows.length || app.pages.some((page) => page.sidebar));
  if (!flat && !hasEntries) {
    if (rowApps?.length && detail?._tag !== "ready") {
      return detail || error ? (
        <AppPagesNotice onRetry={refresh}>
          <T>Apps could not be loaded.</T>
        </AppPagesNotice>
      ) : null;
    }
    return (
      <AppPagesNotice>
        {catalog.apps.length > 0 && !shown.length ? (
          <T>All apps are hidden.</T>
        ) : (
          <T>
            <Var>{server}</Var> has no pages yet.
          </T>
        )}
      </AppPagesNotice>
    );
  }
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
            const target = link(
              row.pageTool,
              onNavigate,
              { row: row.id },
              row.action !== "create" && readOnlyPages.has(row.pageTool),
              row.arguments,
            );
            return (
              <SidebarMenuItem key={`${row.pageTool}:${row.id}`}>
                <AppPageButton
                  target={target}
                  icon={
                    row.action === "create" ? (
                      <PlusIcon className="size-4" />
                    ) : flat ? (
                      <AppWindowIcon className="size-4" />
                    ) : null
                  }
                  label={row.title}
                  detail={row.subtitle}
                />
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
              const target = link(page.pageTool, onNavigate, flat ? {} : undefined, page.readOnly);
              return (
                <SidebarMenuItem key={page.pageTool}>
                  <AppPageButton
                    target={target}
                    size={flat ? "sm" : "default"}
                    icon={<AppWindowIcon className="size-4" />}
                    label={formatAppPageTitle(page.title, page.pageTool)}
                  />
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
