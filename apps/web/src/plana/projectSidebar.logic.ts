import {
  type ScopedThreadRef,
  EXECUTOR_TRACKER,
  EXECUTOR_HOST,
  ExecutorCase,
  ForwardCompatibleOptional,
  ForwardCompatibleArray,
  ExecutorItemsPage,
  executorDeskScope,
  McpAppContextObject,
  threadIssueKeysEqual,
  type McpAppPagesApp,
  type ThreadIssueKey,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface PropertyApp {
  readonly id: string;
  readonly propertyOverviewTool?: string;
  readonly overviewTool: string | null;
  readonly showCaseTool: string;
  readonly filesTool?: string;
  readonly showPropertyTool: string;
}

export function findPropertyApp(
  apps: ReadonlyArray<McpAppPagesApp>,
  id?: string,
): PropertyApp | null {
  for (const app of apps) {
    if (id !== undefined && app.id !== id) continue;
    const tools = new Set(app.pages.map((page) => page.pageTool));
    const tool = (name: string) => `${app.id}.${name}`;
    if (!tools.has(tool("show_case")) || !tools.has(tool("show_property"))) continue;
    return {
      id: app.id,
      ...(tools.has(tool("property_overview"))
        ? { propertyOverviewTool: tool("property_overview") }
        : {}),
      overviewTool: tools.has(tool("overview")) ? tool("overview") : null,
      showCaseTool: tool("show_case"),
      ...(app.pages.some((page) => page.pageTool === tool("show_files") && page.readOnly)
        ? { filesTool: tool("show_files") }
        : {}),
      showPropertyTool: tool("show_property"),
    };
  }
  return null;
}

const Text = Schema.optional(Schema.NullOr(Schema.String));
export const PropertyRef = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  modelContext: Schema.optionalKey(McpAppContextObject),
});

const ProjectCase = Schema.Struct({
  ...ExecutorCase.fields,
  properties: Schema.optional(Schema.Array(PropertyRef)),
  sidebarSections: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  ),
  supportsCompactView: Schema.optional(Schema.Boolean),
  chatShortcuts: ForwardCompatibleOptional(
    ForwardCompatibleArray(
      Schema.Struct({
        label: Schema.Trimmed.check(Schema.isMinLength(1)),
        modelContext: McpAppContextObject,
      }),
    ),
  ),
  deletedAt: Text,
});
export type ProjectCase = typeof ProjectCase.Type;

const Property = Schema.Struct({
  ...PropertyRef.fields,
  subtitle: Text,
});
export type PropertySelection = typeof Property.Type;

const ListPage = Schema.Struct({
  ...ExecutorItemsPage.fields,
  nextCursor: Schema.optional(Schema.Unknown),
  hasClosed: Schema.optional(Schema.Unknown),
});
const decodeListPageOption = Schema.decodeUnknownOption(ListPage);
export const decodeListPage = (raw: unknown) => Option.getOrUndefined(decodeListPageOption(raw));
const decodeItems = <A>(item: Schema.Codec<A, unknown>) => {
  const decodeItem = Schema.decodeUnknownOption(item);
  return (structured: unknown): ReadonlyArray<A> =>
    decodeListPage(structured)?.items.flatMap((raw) => Option.toArray(decodeItem(raw))) ?? [];
};

export const decodeProjectCases = decodeItems(ProjectCase);
const decodeOneCase = Schema.decodeUnknownOption(ProjectCase);
export function decodeProjectCase(structured: unknown, desk: string, key: string) {
  const item = Option.getOrUndefined(decodeOneCase(structured));
  return item?.desk === desk && item.key === key ? item : undefined;
}

export function projectFromPage(data: unknown, { desk, key }: { desk: string; key: string }) {
  return data && typeof data === "object" && "case" in data
    ? decodeProjectCase(data.case, desk, key)
    : undefined;
}
export const decodeProperties = decodeItems(Property);

export interface ProjectFileTarget {
  readonly appId: string;
  readonly desk: string;
  readonly caseKey: string;
  readonly key: string;
  readonly name: string;
}

const decodePresignResult = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Text,
    presignedUrl: Text,
    sandboxPath: Text,
    modelContext: Schema.optionalKey(
      Schema.Struct({
        name: Schema.String,
        desk: Schema.String,
        caseKey: Schema.String,
        key: Schema.String,
      }),
    ),
  }),
);
function candidateSandboxPath(key: string): string | null {
  if (!/^orgs\/[^/]+\//.test(key)) return null;
  const path = key.split("/").slice(2).join("/");
  if (
    !/^(files|outputs|projects)\//.test(path) ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    return null;
  }
  return path;
}

export function decodeProjectFileAccess(
  structured: unknown,
  file: Pick<ProjectFileTarget, "desk" | "caseKey" | "key">,
) {
  const grant = Option.getOrNull(decodePresignResult(structured));
  const url = grant?.presignedUrl ?? grant?.url;
  if (!grant || !url || URL.parse(url)?.protocol !== "https:") return null;
  const path = grant.sandboxPath;
  const context = grant.modelContext;
  return {
    url,
    sandboxPath: path && path === candidateSandboxPath(file.key) ? path : null,
    modelContext:
      context &&
      context.key === file.key &&
      context.caseKey === file.caseKey &&
      context.desk === file.desk
        ? context
        : null,
  };
}

export const caseIssueKey = (
  appId: string,
  project: Pick<ProjectCase, "desk" | "key">,
): ThreadIssueKey => ({
  tracker: EXECUTOR_TRACKER,
  host: EXECUTOR_HOST,
  scope: executorDeskScope(appId, project.desk),
  key: project.key,
});

export const caseDisplayKey = (project: ProjectCase): string =>
  project.displayKey ?? `#${project.key}`;

export const isExecutorAppLink = (
  link: Pick<ThreadIssueKey, "tracker" | "host" | "scope">,
  appId: string | null,
) =>
  link.tracker === EXECUTOR_TRACKER &&
  link.host === EXECUTOR_HOST &&
  link.scope.startsWith(appId === null ? "" : `${appId}/`);

export function linkedCase(links: EnvironmentThreadShell["issues"], appId: string | null) {
  if (!links || links.length <= 1) return links?.[0];
  const preferred = links.filter((link) => isExecutorAppLink(link, appId));
  return preferred.length === 1 ? preferred[0] : undefined;
}

const newestFirst = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
  right.updatedAt.localeCompare(left.updatedAt);

/** While loading, null defers linked chats. Without a project provider, show every chat. */
export const looseChats = (
  shells: ReadonlyArray<EnvironmentThreadShell>,
  appId: string | null | undefined,
): ReadonlyArray<EnvironmentThreadShell> =>
  shells
    .filter(
      (shell) =>
        appId === undefined || !(shell.issues ?? []).some((link) => isExecutorAppLink(link, appId)),
    )
    .toSorted(newestFirst);

/** A project's chats: loaded shells carrying its link plus remote linked threads. */
export function projectChats(input: {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly loadedThreadRefs: ReadonlyArray<ScopedThreadRef>;
  readonly key: ThreadIssueKey;
  readonly linked: ReadonlyArray<{
    readonly id: EnvironmentThreadShell["id"];
    readonly title: string;
    readonly archivedAt: string | null;
  }>;
}): ReadonlyArray<{ readonly id: EnvironmentThreadShell["id"]; readonly title: string }> {
  const local = input.shells
    .filter((shell) => (shell.issues ?? []).some((link) => threadIssueKeysEqual(link, input.key)))
    .toSorted(newestFirst);
  const known = new Set(input.loadedThreadRefs.map((ref) => ref.threadId));
  const remote = input.linked.filter(
    (thread) => thread.archivedAt === null && !known.has(thread.id),
  );
  return [...local, ...remote];
}

export type PlanaSidebarView =
  | { readonly _tag: "root" }
  | {
      readonly _tag: "project";
      readonly desk: string;
      readonly caseKey: string;
      readonly title: string;
    };

export const ROOT_VIEW: PlanaSidebarView = { _tag: "root" };

export const openProjectView = (
  project: Pick<ProjectCase, "desk" | "key" | "title">,
): PlanaSidebarView => ({
  _tag: "project",
  desk: project.desk,
  caseKey: project.key,
  title: project.title,
});

export function isReadOnlyPageTool(apps: ReadonlyArray<McpAppPagesApp>, pageTool: string): boolean {
  return apps.some((app) =>
    app.pages.some((page) => page.pageTool === pageTool && page.readOnly === true),
  );
}
