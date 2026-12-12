import {
  isListedThreadLineage,
  IssueTrackerKind,
  McpAppContextObject,
  threadIssueKeysEqual,
  type McpAppPagesApp,
  type ThreadIssueKey,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * An Executor app that keeps projects (cases) and properties and shows both as pages. Found by its
 * page tools, so a customer's copy under any slug qualifies.
 */
export interface PropertyApp {
  readonly id: string;
  readonly overviewTool: string | null;
  readonly showCaseTool: string;
  readonly showPropertyTool: string;
}

export function findPropertyApp(apps: ReadonlyArray<McpAppPagesApp>): PropertyApp | null {
  for (const app of apps) {
    const tools = new Set(app.pages.map((page) => page.pageTool));
    const tool = (name: string) => `${app.id}.${name}`;
    if (!tools.has(tool("show_case")) || !tools.has(tool("show_property"))) continue;
    return {
      id: app.id,
      overviewTool: tools.has(tool("overview")) ? tool("overview") : null,
      showCaseTool: tool("show_case"),
      showPropertyTool: tool("show_property"),
    };
  }
  return null;
}

const Text = Schema.optional(Schema.NullOr(Schema.String));
const PropertyRef = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  modelContext: Schema.optionalKey(McpAppContextObject),
});
export type PropertySelection = typeof PropertyRef.Type;
const ProjectCase = Schema.Struct({
  key: Schema.String,
  displayKey: Text,
  title: Schema.String,
  url: Text,
  desk: Schema.String,
  state: Schema.Struct({ name: Schema.String, category: Schema.String }),
  properties: Schema.optional(Schema.Array(PropertyRef)),
});
export type ProjectCase = typeof ProjectCase.Type;
const Property = Schema.Struct({ ...PropertyRef.fields, subtitle: Text });
const ProjectFile = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  source: Schema.Literals(["files", "outputs", "r2_upload", "agent_output"]),
});
const decodeItems = <A>(item: Schema.Codec<A, unknown>) => {
  const decodePage = Schema.decodeUnknownOption(
    Schema.Struct({ items: Schema.Array(Schema.Unknown) }),
  );
  const decodeItem = Schema.decodeUnknownOption(item);
  return (structured: unknown): ReadonlyArray<A> =>
    Option.match(decodePage(structured), {
      onNone: () => [],
      onSome: (page) => page.items.flatMap((raw) => Option.toArray(decodeItem(raw))),
    });
};

export const decodeProjectCases = decodeItems(ProjectCase);
const decodeOneCase = Schema.decodeUnknownOption(ProjectCase);
/** `cases.get` answers with the case itself, read as a list so it decodes like `cases.list`. */
export const decodeProjectCase = (structured: unknown): ReadonlyArray<ProjectCase> =>
  Option.toArray(decodeOneCase(structured));
export const decodeProperties = decodeItems(Property);

/** The URL when it is `https:`, so an app's answer can never navigate to `javascript:` or `data:`. */
export function safeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    return new URL(raw).protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Customer uploads live under `files/`, agent deliverables under `outputs/`. */
export type ProjectFileSource = "files" | "outputs";

export interface ProjectFileRow {
  readonly key: string;
  readonly name: string;
  readonly source: ProjectFileSource;
}

export function decodeProjectFiles(structured: unknown): ReadonlyArray<ProjectFileRow> {
  return decodeItems(ProjectFile)(structured).map((file) => ({
    key: file.key,
    name: file.name,
    source: file.source === "outputs" || file.source === "agent_output" ? "outputs" : "files",
  }));
}

const decodePresignResult = Schema.decodeUnknownOption(
  Schema.Struct({ url: Text, presignedUrl: Text }),
);

export const decodePresignedUrl = (structured: unknown): string | null =>
  Option.match(decodePresignResult(structured), {
    onNone: () => null,
    onSome: (result) => safeHttpsUrl(result.presignedUrl ?? result.url) ?? null,
  });

/** Where a project's chats are linked: the case as PR #55's Executor tracker addresses it. */
const EXECUTOR_TRACKER = IssueTrackerKind.make("executor");
const EXECUTOR_HOST = "executor";

export function caseIssueKey(appId: string, project: ProjectCase): ThreadIssueKey {
  return {
    tracker: EXECUTOR_TRACKER,
    host: EXECUTOR_HOST,
    scope: `${appId}/${project.desk}`,
    key: project.key,
  };
}

export function caseDisplayKey(project: ProjectCase): string {
  return project.displayKey ?? `#${project.key}`;
}

const isListedChat = (shell: EnvironmentThreadShell) =>
  shell.archivedAt === null && isListedThreadLineage(shell.lineage);

const newestFirst = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
  right.updatedAt.localeCompare(left.updatedAt);

/** Chats not linked to any case in this property app, newest first. */
export function looseChats(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentThreadShell["environmentId"],
  appId: string,
): ReadonlyArray<EnvironmentThreadShell> {
  const appPrefix = `${appId}/`;
  return shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        isListedChat(shell) &&
        !(shell.issues ?? []).some(
          (link) => link.tracker === EXECUTOR_TRACKER && link.scope.startsWith(appPrefix),
        ),
    )
    .toSorted(newestFirst);
}

interface ProjectChatRow {
  readonly id: EnvironmentThreadShell["id"];
  readonly title: string;
}

/**
 * A project's chats: loaded shells that carry its link, which update the moment a link lands, plus
 * what `issues.linkedThreads` found beyond the loaded shells.
 */
export function projectChats(input: {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentThreadShell["environmentId"];
  readonly key: ThreadIssueKey;
  readonly linked: ReadonlyArray<{
    readonly id: EnvironmentThreadShell["id"];
    readonly title: string;
    readonly archivedAt: string | null;
  }>;
}): ReadonlyArray<ProjectChatRow> {
  const local = input.shells
    .filter(
      (shell) =>
        shell.environmentId === input.environmentId &&
        isListedChat(shell) &&
        (shell.issues ?? []).some((link) => threadIssueKeysEqual(link, input.key)),
    )
    .toSorted(newestFirst);
  const known = new Set(
    input.shells
      .filter((shell) => shell.environmentId === input.environmentId)
      .map((shell) => shell.id),
  );
  const remote = input.linked.filter(
    (thread) => thread.archivedAt === null && !known.has(thread.id),
  );
  return [...local, ...remote].map(({ id, title }) => ({ id, title }));
}

/** Which sidebar the customer sees: every project, or one project drilled into. */
export type PlanaSidebarView =
  | { readonly _tag: "root" }
  | {
      readonly _tag: "project";
      readonly desk: string;
      readonly caseKey: string;
      readonly title: string;
    };

export const ROOT_VIEW: PlanaSidebarView = { _tag: "root" };

export const openProjectView = (project: ProjectCase): PlanaSidebarView => ({
  _tag: "project",
  desk: project.desk,
  caseKey: project.key,
  title: project.title,
});
