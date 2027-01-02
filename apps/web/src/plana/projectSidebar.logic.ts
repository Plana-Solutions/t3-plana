import {
  isListedThreadLineage,
  EXECUTOR_TRACKER,
  EXECUTOR_HOST,
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  executorDeskScope,
  McpAppContextObject,
  threadIssueKeysEqual,
  type McpAppPagesApp,
  type ThreadIssueKey,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { municipalApp } from "@t3tools/shared/planaAssessment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface PropertyApp {
  readonly id: string;
  readonly overviewTool: string | null;
  readonly propertyOverviewTool?: string;
  readonly showCaseTool: string;
  readonly filesTool?: string;
  readonly showPropertyTool: string | null;
}

export function findProjectApp(apps: ReadonlyArray<McpAppPagesApp>): PropertyApp | null {
  const propertyApp = findPropertyApp(apps);
  if (propertyApp) return propertyApp;
  for (const app of apps) {
    const showCaseTool = `${app.id}.show_case`;
    const overviewTool = `${app.id}.overview`;
    if (
      app.pages.some((page) => page.pageTool === showCaseTool) &&
      app.pages.some((page) => page.pageTool === overviewTool && page.sidebar) &&
      // Older hosted catalogs omit optional page metadata and non-page registry tools.
      (app.id === municipalApp ||
        (app.projectTool === showCaseTool &&
          [
            showCaseTool,
            overviewTool,
            app.id + ".properties.suggest",
            app.id + ".properties.resolve",
          ].every((name) => app.pages.some((page) => page.pageTool === name && page.readOnly))))
    )
      return { id: app.id, showCaseTool, overviewTool, showPropertyTool: null };
  }
  return null;
}

export function casePageArgs(app: PropertyApp, desk: string, key: string) {
  return app.showPropertyTool ? { desk, key } : { project: { app: app.id, desk, key } };
}

export function findPropertyApp(
  apps: ReadonlyArray<McpAppPagesApp>,
  id?: string,
): (PropertyApp & { readonly showPropertyTool: string }) | null {
  for (const app of apps) {
    if (id !== undefined && app.id !== id) continue;
    const tools = new Set(app.pages.map((page) => page.pageTool));
    const tool = (name: string) => `${app.id}.${name}`;
    if (!tools.has(tool("show_case")) || !tools.has(tool("show_property"))) continue;
    return {
      id: app.id,
      overviewTool: tools.has(tool("overview")) ? tool("overview") : null,
      ...(tools.has(tool("property_overview"))
        ? { propertyOverviewTool: tool("property_overview") }
        : {}),
      showCaseTool: tool("show_case"),
      ...(app.pages.some((page) => page.pageTool === tool("show_files") && page.readOnly)
        ? { filesTool: tool("show_files") }
        : {}),
      showPropertyTool: tool("show_property"),
    };
  }
  return null;
}

export function sidebarAppEntries(entry: McpAppPagesApp, primary: PropertyApp): McpAppPagesApp {
  if (entry.id !== primary.id) return entry;
  const isOverview = (tool: string) =>
    tool === primary.overviewTool || tool === primary.propertyOverviewTool;
  return {
    ...entry,
    pages: entry.pages.filter(
      (page) =>
        !isOverview(page.pageTool) &&
        (primary.showPropertyTool !== null || page.pageTool !== primary.showCaseTool),
    ),
    rows: entry.rows.filter(
      (row) =>
        !isOverview(row.pageTool) &&
        row.pageTool !== primary.showPropertyTool &&
        (row.action === "create" || row.pageTool !== primary.showCaseTool),
    ),
  };
}

const Text = Schema.optional(Schema.NullOr(Schema.String));
export const PropertyRef = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  modelContext: Schema.optionalKey(McpAppContextObject),
});
export type PropertySelection = typeof PropertyRef.Type;

const ProjectState = Schema.Struct({
  name: Schema.String,
  displayName: Text,
  category: Schema.String,
  closeReason: Text,
});
const ProjectCase = Schema.Struct({
  key: Schema.String,
  displayKey: Text,
  title: Schema.String,
  url: Text,
  desk: Schema.String,
  state: ProjectState,
  states: Schema.optional(Schema.Array(ProjectState)),
  properties: Schema.optional(Schema.Array(PropertyRef)),
  sidebarSections: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  ),
  supportsPropertyLinks: Schema.optional(Schema.Boolean),
  supportsCompactView: Schema.optional(Schema.Boolean),
  chatShortcuts: ForwardCompatibleOptional(
    ForwardCompatibleArray(
      Schema.Struct({
        label: Schema.Trimmed.check(Schema.isMinLength(1)),
        modelContext: McpAppContextObject,
      }),
    ),
  ),
  body: Schema.optional(Schema.String),
  projectDetails: Schema.optional(
    Schema.Struct({
      revision: Schema.Int,
      lead: Schema.String,
      start: Schema.String,
      end: Schema.String,
    }),
  ),
  supportsProjectDeletion: Schema.optional(Schema.Boolean),
  deletedAt: Text,
});
export type ProjectCase = typeof ProjectCase.Type;

const Property = Schema.Struct({
  ...PropertyRef.fields,
  sourceFolder: Text,
  subtitle: Text,
  archived: Schema.optional(Schema.Boolean),
});
const decodeItemsPage = Schema.decodeUnknownOption(
  Schema.Struct({ items: Schema.Array(Schema.Unknown) }),
);
const decodeItems = <A>(item: Schema.Codec<A, unknown>) => {
  const decodeItem = Schema.decodeUnknownOption(item);
  return (structured: unknown): ReadonlyArray<A> =>
    Option.match(decodeItemsPage(structured), {
      onNone: () => [],
      onSome: (page) => page.items.flatMap((raw) => Option.toArray(decodeItem(raw))),
    });
};

export const decodeProjectCases = decodeItems(ProjectCase);
const decodeOneCase = Schema.decodeUnknownOption(ProjectCase);
export const decodeProjectCase = (structured: unknown): ReadonlyArray<ProjectCase> =>
  Option.toArray(decodeOneCase(structured));
const decodeCasePage = Schema.decodeUnknownOption(
  Schema.Struct({
    view: Schema.Literal("case"),
    case: ProjectCase,
    section: Text,
  }),
);

// Earlier Executor replies carry the resolved project but no pageLink.
export function legacyProjectLink(tool: string, data: unknown) {
  if (!tool.endsWith(".show_case")) return undefined;
  const page = decodeCasePage(data);
  if (Option.isNone(page)) return undefined;
  const {
    case: { desk, key, title, deletedAt },
    section,
  } = page.value;
  if (deletedAt || !desk || !key || !title) return undefined;
  return { title, arguments: { desk, key, ...(section ? { section } : {}) } };
}

export const decodeProperties = decodeItems(Property);

function safeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    return new URL(raw).protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

export const ProjectFileTarget = Schema.Struct({
  appId: Schema.NonEmptyString,
  desk: Schema.NonEmptyString,
  caseKey: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
});
export type ProjectFileTarget = typeof ProjectFileTarget.Type;
export const isProjectFileTarget = Schema.is(ProjectFileTarget);

const isCaseFileList = Schema.is(
  Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        key: Schema.NonEmptyString,
        name: Schema.NonEmptyString,
        source: Schema.String,
      }),
    ),
  }),
);

export function caseFiles(page: unknown) {
  return isCaseFileList(page) ? page.items : [];
}

export function caseDocuments(page: unknown) {
  return caseFiles(page).filter((item) => item.source === "files");
}

export function caseFileName(name: string) {
  return name.replace(/^Projects\/[^/]+\//, "");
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
export function decodeProjectFileAccess(
  structured: unknown,
  file: Pick<ProjectFileTarget, "desk" | "caseKey" | "key">,
) {
  const grant = Option.getOrNull(decodePresignResult(structured));
  const url = safeHttpsUrl(grant?.presignedUrl ?? grant?.url);
  if (!grant || !url) return null;
  const path = grant.sandboxPath;
  const context = grant.modelContext;
  return {
    url,
    sandboxPath:
      path &&
      /^(files|outputs|projects)\//.test(path) &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      !path.split("/").some((part) => part === "" || part === "." || part === "..") &&
      /^orgs\/[^/]+\//.test(file.key) &&
      file.key.split("/").slice(2).join("/") === path
        ? path
        : null,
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

const isListedChat = (shell: EnvironmentThreadShell) =>
  shell.archivedAt === null && isListedThreadLineage(shell.lineage);

const newestFirst = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
  right.updatedAt.localeCompare(left.updatedAt);

/** While loading, null defers linked chats. Without a project provider, show every chat. */
export const looseChats = (
  shells: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentThreadShell["environmentId"],
  appId: string | null | undefined,
): ReadonlyArray<EnvironmentThreadShell> =>
  shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        isListedChat(shell) &&
        (appId === undefined ||
          !(shell.issues ?? []).some((link) => isExecutorAppLink(link, appId))),
    )
    .toSorted(newestFirst);

/** A project's chats: loaded shells carrying its link plus remote linked threads. */
export function projectChats(input: {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentThreadShell["environmentId"];
  readonly key: ThreadIssueKey;
  readonly linked: ReadonlyArray<{
    readonly id: EnvironmentThreadShell["id"];
    readonly title: string;
    readonly archivedAt: string | null;
  }>;
}): ReadonlyArray<{ readonly id: EnvironmentThreadShell["id"]; readonly title: string }> {
  const local = input.shells
    .filter(
      (shell) =>
        shell.environmentId === input.environmentId &&
        isListedChat(shell) &&
        (shell.issues ?? []).some((link) => threadIssueKeysEqual(link, input.key)),
    )
    .toSorted(newestFirst);
  const known = new Set(
    input.shells.filter((s) => s.environmentId === input.environmentId).map((s) => s.id),
  );
  const remote = input.linked.filter(
    (thread) => thread.archivedAt === null && !known.has(thread.id),
  );
  return [...local, ...remote].map(({ id, title }) => ({ id, title }));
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
