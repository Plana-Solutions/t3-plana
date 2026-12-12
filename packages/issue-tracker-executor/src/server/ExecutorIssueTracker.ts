/**
 * Cases kept by Executor apps, read as issues. An app qualifies by its tools, not its name: it
 * needs `cases.list`, `cases.get` and `desks.list`. `cases.create`, `cases.update`,
 * `cases.setState`, `cases.comment` and `cases.candidates` are optional and each gates its own
 * action. A scope is one desk of one app, written `<app slug>/<desk key>`.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  IssueEventKind,
  IssueTrackerKind,
  type IssueActor,
  type IssueCapabilities,
  type IssueState,
  type StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import { ExecutorMcp, type ExecutorMcpError } from "./ExecutorMcp.ts";

export const KIND = IssueTrackerKind.make("executor");

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: KIND,
  displayName: "Executor",
  host: "executor",
  scopeNoun: "desk",
  credential: { label: "Executor sign-in", helpUrl: null },
  keyless: true,
};

/** What an app may offer. The detail's permissions say which of the writes this app has. */
const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
};

const REQUIRED_TOOLS = ["cases.list", "cases.get", "desks.list"] as const;
const TOOLS = [
  ...REQUIRED_TOOLS,
  "cases.create",
  "cases.update",
  "cases.setState",
  "cases.comment",
  "cases.candidates",
] as const;
type ToolName = (typeof TOOLS)[number];

interface CaseApp {
  readonly slug: string;
  readonly name: string;
  /** What Executor addresses the app's tools by: `tools.<slug>.` or `tools["<slug>"].`. */
  readonly prefix: string;
  readonly tools: ReadonlySet<ToolName>;
}

// Discovery costs a search over every Executor tool, about two seconds, and apps change rarely.
const APPS_TTL_MS = 5 * 60_000;
const CASES_LIST_PATH = /^tools(?:\.([A-Za-z_$][\w$]*)|\["([^"]+)"\])\.cases\.list$/u;

const Text = Schema.optional(Schema.NullOr(Schema.String));
const CaseState = Schema.Struct({
  name: Schema.String,
  category: Schema.String,
  closeReason: Text,
});
const caseFields = {
  key: Schema.String,
  displayKey: Text,
  title: Schema.String,
  url: Text,
  desk: Schema.String,
  author: Text,
  state: CaseState,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Text,
  assignees: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  commentCount: Schema.optional(Schema.Number),
};
const Case = Schema.Struct(caseFields);
type Case = typeof Case.Type;
const CaseDetail = Schema.Struct({
  ...caseFields,
  body: Schema.String,
  states: Schema.Array(CaseState),
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      author: Text,
      body: Schema.String,
      createdAt: Schema.String,
    }),
  ),
  events: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      actor: Text,
      detail: Text,
      createdAt: Schema.String,
    }),
  ),
});
type CaseDetail = typeof CaseDetail.Type;

const decodeCase = Schema.decodeUnknownOption(CaseDetail);
const decodePage = Schema.decodeUnknownOption(
  Schema.Struct({ items: Schema.Array(Case), nextCursor: Text }),
);
const decodeCreated = Schema.decodeUnknownOption(
  Schema.Struct({ key: Schema.String, displayKey: Text, url: Text }),
);
const decodeDesks = Schema.decodeUnknownOption(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.String })),
  }),
);
const decodeCandidates = Schema.decodeUnknownOption(
  Schema.Struct({ labels: Schema.Array(Schema.String), assignees: Schema.Array(Schema.String) }),
);
const decodeSearch = Schema.decodeUnknownOption(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ path: Schema.String })),
    namespaces: Schema.optional(
      Schema.Array(Schema.Struct({ path: Schema.String, app: Schema.optional(Schema.String) })),
    ),
  }),
);
const decodeDescribe = Schema.decodeUnknownOption(
  Schema.Struct({ items: Schema.Array(Schema.Struct({ path: Schema.String })) }),
);
/** Executor's `call` answer: how the run went, then how the one tool in it went. */
const decodeCall = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.String,
    execution: Schema.optional(
      Schema.Struct({
        value: Schema.optional(
          Schema.Struct({
            ok: Schema.Boolean,
            value: Schema.optional(Schema.Unknown),
            error: Schema.optional(Schema.Unknown),
          }),
        ),
      }),
    ),
  }),
);
const isEventKind = Schema.is(IssueEventKind);

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** The app's own words for a refusal, without the wrapper Executor puts around a thrown error. */
function appMessage(error: unknown): string | undefined {
  if (!Predicate.isObject(error)) return undefined;
  const response = error["response"];
  const raw =
    (Predicate.isObject(response) ? text(response["message"]) : undefined) ??
    text(error["message"]);
  return raw?.replace(/^The app threw \w*Error: /u, "");
}

/** Apps name people by plain text, so the name is all an actor has. */
const toActor = (name: string | null | undefined): IssueActor | null => {
  const login = text(name);
  return login === undefined ? null : { login, name: null, avatarUrl: null };
};

function toState(state: typeof CaseState.Type): IssueState {
  const name = text(state.name) ?? state.category;
  if (state.category !== "closed") return { category: "open", name };
  const closeReason = text(state.closeReason);
  return { category: "closed", name, ...(closeReason === undefined ? {} : { closeReason }) };
}

/** An app with no page of its own for a case links to the Executor it lives on. */
function toSummary(item: Case, serverOrigin: string): TrackerIssueSummary {
  return {
    key: item.key,
    displayKey: text(item.displayKey) ?? `#${item.key}`,
    title: text(item.title) ?? "Untitled",
    url: text(item.url) ?? serverOrigin,
    author: toActor(item.author),
    state: toState(item.state),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    closedAt: item.closedAt ?? null,
    assignees: item.assignees.flatMap((name) => toActor(name) ?? []),
    labels: item.labels.flatMap((label) => {
      const name = text(label);
      return name === undefined ? [] : [{ name, color: null }];
    }),
    commentCount: item.commentCount ?? 0,
  };
}

function toDetail(item: CaseDetail, app: CaseApp, serverOrigin: string): TrackerIssueDetail {
  const canUpdate = app.tools.has("cases.update");
  return {
    ...toSummary(item, serverOrigin),
    commentCount: item.commentCount ?? item.comments.length,
    body: item.body,
    viewer: null,
    viewerPermissions: {
      setState: app.tools.has("cases.setState"),
      comment: app.tools.has("cases.comment"),
      edit: canUpdate,
      labels: canUpdate,
      assignees: canUpdate,
    },
    states: item.states.map(toState),
    comments: item.comments.map((comment) => ({
      id: comment.id,
      author: toActor(comment.author),
      body: comment.body,
      createdAt: comment.createdAt,
      url: null,
    })),
    commentsCursor: null,
    events: item.events.flatMap((event) =>
      isEventKind(event.kind)
        ? [
            {
              // Apps number comments and events apart, and a timeline keys both by id.
              id: `event-${event.id}`,
              kind: event.kind,
              actor: toActor(event.actor),
              createdAt: event.createdAt,
              detail: text(event.detail) ?? null,
            },
          ]
        : [],
    ),
    linkedPullRequests: [],
  };
}

const failure = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  cause?: unknown,
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

/** No server chosen or a refused sign-in leaves the whole tracker unusable, not one request. */
const fromMcp = (operation: string) => (error: ExecutorMcpError) =>
  failure(operation, error.reason === "failed" ? "failed" : "unauthenticated", error.detail, error);

export const make: Effect.Effect<StandaloneIssueTrackerApi, never, ExecutorMcp> = Effect.gen(
  function* () {
    const executor = yield* ExecutorMcp;
    const discovering = yield* Semaphore.make(1);
    let known:
      | {
          readonly fingerprint: string;
          readonly at: number;
          readonly apps: ReadonlyArray<CaseApp>;
        }
      | undefined;

    const callExecutor = <A>(
      operation: string,
      tool: string,
      args: Record<string, unknown>,
      decode: (answer: unknown) => Option.Option<A>,
    ) =>
      executor.callTool(tool, args).pipe(
        Effect.mapError(fromMcp(operation)),
        Effect.flatMap((answer) =>
          Effect.fromOption(decode(answer)).pipe(
            Effect.mapError(() =>
              failure(operation, "failed", `Executor answered ${tool} in a way T3 cannot read.`),
            ),
          ),
        ),
      );

    /** Every app with the case tools, found by searching for the one tool they all have. */
    const discover = Effect.fn("ExecutorIssueTracker.discover")(function* (operation: string) {
      const found = yield* callExecutor(
        operation,
        "search",
        { query: "cases.list", limit: 50 },
        decodeSearch,
      );
      const candidates = found.items.flatMap(({ path }) => {
        const match = CASES_LIST_PATH.exec(path);
        const slug = match?.[1] ?? match?.[2];
        if (slug === undefined) return [];
        const prefix = path.slice(0, -"cases.list".length);
        const name = found.namespaces?.find((space) => `${space.path}.` === prefix)?.app;
        return [{ slug, prefix, name: text(name) ?? slug }];
      });
      const apps = yield* Effect.forEach(
        candidates,
        (candidate) =>
          callExecutor(
            operation,
            "describe",
            { paths: TOOLS.map((tool) => candidate.prefix + tool) },
            decodeDescribe,
          ).pipe(
            Effect.map((described): ReadonlyArray<CaseApp> => {
              const listed = new Set(described.items.map((item) => item.path));
              const tools = new Set(TOOLS.filter((tool) => listed.has(candidate.prefix + tool)));
              return REQUIRED_TOOLS.every((tool) => tools.has(tool))
                ? [{ ...candidate, tools }]
                : [];
            }),
            // One app Executor cannot describe must not hide the others.
            Effect.catch((error) =>
              Effect.logWarning("An Executor app's tools could not be described.", {
                app: candidate.slug,
                detail: error.detail,
              }).pipe(Effect.as([])),
            ),
          ),
        { concurrency: 4 },
      );
      return apps.flat();
    });

    /** The case apps the user has not hidden, re-read every few minutes, on a refresh, or when the server changes. */
    const caseApps = (operation: string, refresh = false) =>
      discovering.withPermits(1)(
        Effect.gen(function* () {
          const server = yield* executor.server.pipe(Effect.mapError(fromMcp(operation)));
          const now = yield* Clock.currentTimeMillis;
          if (
            refresh ||
            known === undefined ||
            known.fingerprint !== server.fingerprint ||
            now - known.at >= APPS_TTL_MS
          ) {
            known = { fingerprint: server.fingerprint, at: now, apps: yield* discover(operation) };
          }
          return {
            origin: server.origin,
            apps: known.apps.filter((app) => !server.hiddenApps.has(app.slug)),
          };
        }),
      );

    const requireDesk = Effect.fn("ExecutorIssueTracker.requireDesk")(function* (
      operation: string,
      scope: string,
      refresh = false,
    ) {
      const slash = scope.indexOf("/");
      const slug = slash < 0 ? scope : scope.slice(0, slash);
      const desk = slash < 0 ? "" : scope.slice(slash + 1);
      const { apps, origin } = yield* caseApps(operation, refresh);
      const app = apps.find((candidate) => candidate.slug === slug);
      if (app === undefined || desk === "") {
        return yield* failure(
          operation,
          "failed",
          `No Executor app named "${slug}" keeps cases. Pick a desk again in Settings.`,
        );
      }
      return { app, desk, origin };
    });

    const callApp = <A>(
      operation: string,
      app: CaseApp,
      tool: ToolName,
      input: Record<string, unknown>,
      decode: (answer: unknown) => Option.Option<A>,
    ): Effect.Effect<A, IssueTrackerError> => {
      if (!app.tools.has(tool)) {
        return Effect.fail(failure(operation, "failed", `${app.name} has no ${tool} tool.`));
      }
      return callExecutor(
        operation,
        "call",
        { calls: { path: app.prefix + tool, input } },
        decodeCall,
      ).pipe(
        Effect.flatMap((run) => {
          const answer = run.execution?.value;
          if (run.status !== "completed" || answer === undefined) {
            return Effect.fail(
              failure(
                operation,
                "failed",
                `Executor did not finish ${tool} (${run.status}). If it waits for approval, allow the tool in Executor.`,
              ),
            );
          }
          if (!answer.ok) {
            // The app changed under the cached tool list; the next call reads it again.
            if (Predicate.isObject(answer.error) && answer.error["kind"] === "UnknownTool") {
              known = undefined;
            }
            return Effect.fail(
              failure(
                operation,
                "failed",
                appMessage(answer.error) ?? `${app.name} could not run ${tool}.`,
              ),
            );
          }
          return Effect.fromOption(decode(answer.value)).pipe(
            Effect.mapError(() =>
              failure(operation, "failed", `${app.name} answered ${tool} in a way T3 cannot read.`),
            ),
          );
        }),
      );
    };

    const readCase = Effect.fn("ExecutorIssueTracker.readCase")(function* (
      operation: string,
      input: { readonly scope: string; readonly key: string },
    ) {
      const { app, desk, origin } = yield* requireDesk(operation, input.scope);
      const found = yield* callApp(
        operation,
        app,
        "cases.get",
        { desk, key: input.key },
        decodeCase,
      );
      if (found.desk !== desk || found.key !== input.key) {
        return yield* failure(operation, "not-found", "This desk has no case by that key.");
      }
      return { app, desk, found, origin };
    });

    const api: StandaloneIssueTrackerApi = {
      kind: KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      // Cases have no web page of their own, so no pasted link names one.
      parseIssueUrl: () => null,

      probeCredential: Effect.fn("ExecutorIssueTracker.probeCredential")(function* (_, options) {
        const { apps, origin } = yield* caseApps("probeCredential", options?.refresh === true);
        if (apps.length === 0) {
          return yield* failure(
            "probeCredential",
            "failed",
            "No app on this Executor keeps cases. An app needs cases.list, cases.get and desks.list tools.",
          );
        }
        const listed = yield* Effect.forEach(
          apps,
          (app) =>
            callApp("probeCredential", app, "desks.list", {}, decodeDesks).pipe(
              Effect.map((desks) =>
                desks.items.flatMap((desk) => {
                  const key = text(desk.key);
                  const name = text(desk.name) ?? key;
                  return key === undefined || name === undefined
                    ? []
                    : [
                        {
                          key: `${app.slug}/${key}`,
                          name: apps.length === 1 ? name : `${name} (${app.name})`,
                        },
                      ];
                }),
              ),
              Effect.tapError((error) =>
                Effect.logWarning("An Executor app's desks could not be listed.", {
                  app: app.slug,
                  detail: error.detail,
                }),
              ),
              Effect.result,
            ),
          { concurrency: 4 },
        );
        const failed = listed.flatMap((result) =>
          Result.isFailure(result) ? [result.failure] : [],
        );
        // One app that cannot list its desks must not take the others' away, but with none listed
        // there is nothing to link a project to.
        if (failed.length === listed.length) return yield* failed[0]!;
        return {
          account: origin.replace(/^https?:\/\//u, ""),
          scopes: listed.flatMap((result) => (Result.isSuccess(result) ? result.success : [])),
        };
      }),

      getViewer: () =>
        Effect.fail(
          failure(
            "getViewer",
            "failed",
            "Executor does not say who is signed in, so cases cannot be narrowed to yours.",
          ),
        ),

      listIssues: Effect.fn("ExecutorIssueTracker.listIssues")(function* (input) {
        const { app, desk, origin } = yield* requireDesk("listIssues", input.scope, input.refresh);
        if (input.involvement === "mentioned") return { items: [], nextCursor: null };
        const assignee = input.involvement === "assigned" ? input.viewer : input.assignee;
        const query = text(input.query);
        const page = yield* callApp(
          "listIssues",
          app,
          "cases.list",
          {
            desk,
            state: input.state,
            sort: input.sort,
            limit: input.limit,
            ...(query === undefined ? {} : { query }),
            ...(input.labels === undefined || input.labels.length === 0
              ? {}
              : { labels: input.labels }),
            ...(assignee === undefined ? {} : { assignee }),
            ...(input.involvement === "authored" ? { author: input.viewer } : {}),
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          },
          decodePage,
        );
        return {
          items: page.items.map((item) => toSummary(item, origin)),
          nextCursor: text(page.nextCursor) ?? null,
        };
      }),

      getIssue: Effect.fn("ExecutorIssueTracker.getIssue")(function* (input) {
        const { app, found, origin } = yield* readCase("getIssue", input);
        return toDetail(found, app, origin);
      }),

      // `cases.get` answers with the whole conversation, so there is never an older page.
      getComments: () => Effect.succeed({ comments: [], nextCursor: null }),

      create: Effect.fn("ExecutorIssueTracker.create")(function* (input) {
        const { app, desk, origin } = yield* requireDesk("create", input.scope);
        const created = yield* callApp(
          "create",
          app,
          "cases.create",
          {
            desk,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          },
          decodeCreated,
        );
        return {
          key: created.key,
          displayKey: text(created.displayKey) ?? `#${created.key}`,
          url: text(created.url) ?? origin,
        };
      }),

      comment: Effect.fn("ExecutorIssueTracker.comment")(function* (input) {
        const { app, desk } = yield* readCase("comment", input);
        yield* callApp(
          "comment",
          app,
          "cases.comment",
          { desk, key: input.key, body: input.body },
          Option.some,
        );
      }),

      update: Effect.fn("ExecutorIssueTracker.update")(function* (input) {
        const { app, desk } = yield* readCase("update", input);
        yield* callApp(
          "update",
          app,
          "cases.update",
          {
            desk,
            key: input.key,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
            ...(input.labels === undefined ? {} : { labels: input.labels }),
            ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
          },
          Option.some,
        );
      }),

      setState: Effect.fn("ExecutorIssueTracker.setState")(function* (input) {
        const { app, desk } = yield* readCase("setState", input);
        yield* callApp(
          "setState",
          app,
          "cases.setState",
          { desk, key: input.key, state: input.state },
          Option.some,
        );
      }),

      listCandidates: Effect.fn("ExecutorIssueTracker.listCandidates")(function* (input) {
        const { app, desk } = yield* requireDesk("listCandidates", input.scope);
        if (!app.tools.has("cases.candidates")) {
          return { labels: [], assignees: [], truncated: false };
        }
        const offered = yield* callApp(
          "listCandidates",
          app,
          "cases.candidates",
          { desk },
          decodeCandidates,
        );
        return {
          labels: offered.labels.flatMap((label) => {
            const name = text(label);
            return name === undefined ? [] : [{ name, color: null, description: null }];
          }),
          assignees: offered.assignees.flatMap((name) => {
            const actor = toActor(name);
            return actor === null ? [] : [{ ...actor, id: actor.login }];
          }),
          truncated: false,
        };
      }),
    };
    return api;
  },
);
