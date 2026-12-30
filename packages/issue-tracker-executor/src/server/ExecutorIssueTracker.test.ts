import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";

import * as ExecutorIssueTracker from "./ExecutorIssueTracker.ts";
import { ExecutorMcp, ExecutorMcpError } from "./ExecutorMcp.ts";

type Handler = (input: Record<string, unknown>) => unknown;
type FakeApp = { readonly name: string; readonly tools: Record<string, Handler> };

const aCase = (key: string, overrides: Record<string, unknown> = {}) => ({
  key,
  displayKey: `#${key}`,
  desk: "general",
  title: `Case ${key}`,
  author: "Anna",
  state: { name: "Open", category: "open" },
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  assignees: ["Björn"],
  labels: ["bygglov"],
  commentCount: 1,
  ...overrides,
});

const aDetail = (key: string, overrides: Record<string, unknown> = {}) =>
  aCase(key, {
    body: "Tenant reports noise.",
    states: [
      { name: "Open", category: "open" },
      { name: "Done", category: "closed", closeReason: "completed" },
    ],
    comments: [
      { id: "1", author: "Anna", body: "Called them.", createdAt: "2026-12-02T00:00:00.000Z" },
    ],
    events: [
      { id: "2", kind: "labeled", detail: "bygglov", createdAt: "2026-12-02T00:00:00.000Z" },
      { id: "3", kind: "moved-house", createdAt: "2026-12-02T00:00:00.000Z" },
    ],
    ...overrides,
  });

/** Answers `search`, `describe` and `call` over a set of apps, the way Executor's endpoint does. */
function fakeExecutor(
  apps: Record<string, FakeApp>,
  server: {
    readonly hidden?: ReadonlyArray<string>;
    readonly off?: boolean;
    /** Apps whose tools Executor fails to describe. */
    readonly undescribable?: ReadonlyArray<string>;
  } = {},
) {
  const calls: Array<{ readonly path: string; readonly input: Record<string, unknown> }> = [];
  const state = { fingerprint: "first", searches: 0 };
  const prefixOf = (slug: string) => `tools["${slug}"].`;
  const paths = Object.entries(apps).flatMap(([slug, app]) =>
    Object.keys(app.tools).map((tool) => prefixOf(slug) + tool),
  );
  const off = new ExecutorMcpError({ reason: "off", detail: "Choose an app server." });
  const executor = ExecutorMcp.of({
    server: server.off
      ? Effect.fail(off)
      : Effect.sync(() => ({
          origin: "https://executor.test",
          fingerprint: state.fingerprint,
          hiddenApps: new Set(server.hidden ?? []),
        })),
    callTool: (name, args) =>
      Effect.suspend((): Effect.Effect<unknown, ExecutorMcpError> => {
        if (name === "search") {
          state.searches += 1;
          return Effect.succeed({
            items: paths.map((path) => ({ path })),
            namespaces: Object.entries(apps).map(([slug, app]) => ({
              path: `tools["${slug}"]`,
              app: app.name,
            })),
          });
        }
        if (name === "describe") {
          const asked = args["paths"] as ReadonlyArray<string>;
          if (server.undescribable?.some((slug) => asked[0]?.startsWith(prefixOf(slug)))) {
            return Effect.fail(new ExecutorMcpError({ reason: "failed", detail: "Timed out." }));
          }
          return Effect.succeed({
            items: asked.filter((path) => paths.includes(path)).map((path) => ({ path })),
          });
        }
        const { path, input } = args["calls"] as {
          path: string;
          input: Record<string, unknown>;
        };
        calls.push({ path, input });
        const [slug, app] = Object.entries(apps).find(([id]) => path.startsWith(prefixOf(id)))!;
        try {
          const value = app.tools[path.slice(prefixOf(slug).length)]!(input);
          return Effect.succeed({
            status: "completed",
            execution: { ok: true, value: { path, ok: true, value } },
          });
        } catch (error) {
          const message = `The app threw Error: ${(error as Error).message}`;
          return Effect.succeed({
            status: "completed",
            execution: {
              ok: true,
              value: { path, ok: false, error: { kind: "ToolFailure", response: { message } } },
            },
          });
        }
      }),
  });
  const tracker = ExecutorIssueTracker.make.pipe(
    Effect.map((api) => api as Required<StandaloneIssueTrackerApi>),
    Effect.provideService(ExecutorMcp, executor),
  );
  return { tracker, calls, state };
}

const fullApp = (overrides: Record<string, Handler> = {}): FakeApp => ({
  name: "Plana Property",
  tools: {
    "cases.list": () => ({ items: [aCase("7")], nextCursor: "50" }),
    "cases.get": (input) => aDetail(String(input["key"])),
    "desks.list": () => ({ items: [{ key: "general", name: "General" }] }),
    "cases.create": () => ({ key: "8", displayKey: "#8" }),
    "cases.update": () => ({}),
    "cases.setState": () => ({}),
    "cases.comment": () => ({}),
    "cases.candidates": () => ({ labels: ["bygglov"], assignees: ["Björn"] }),
    ...overrides,
  },
});

const target = { cwd: "/w", host: "executor", scope: "plana-property/general" };
const credential = { token: "", fields: {} };

describe("ExecutorIssueTracker", () => {
  it.effect("offers the desks of every app that has the case tools", () =>
    Effect.gen(function* () {
      const readOnly: FakeApp = {
        name: "Support",
        tools: {
          "cases.list": () => ({ items: [] }),
          "cases.get": () => aDetail("1"),
          "desks.list": () => ({ items: [{ key: "inbox", name: "Inbox" }] }),
        },
      };
      const notATracker: FakeApp = { name: "Notes", tools: { "cases.list": () => ({}) } };
      const { tracker } = fakeExecutor(
        {
          "plana-property": fullApp(),
          support: readOnly,
          notes: notATracker,
          secret: fullApp(),
        },
        { hidden: ["secret"] },
      );
      const probe = yield* (yield* tracker).probeCredential(credential);
      expect(probe).toEqual({
        account: "executor.test",
        scopes: [
          { key: "plana-property/general", name: "General (Plana Property)" },
          { key: "support/inbox", name: "Inbox (Support)" },
        ],
      });
    }),
  );

  it.effect("keeps the apps it can describe when another cannot be described", () =>
    Effect.gen(function* () {
      const { tracker } = fakeExecutor(
        { "plana-property": fullApp(), broken: fullApp() },
        { undescribable: ["broken"] },
      );
      const probe = yield* (yield* tracker).probeCredential(credential);
      expect(probe.scopes).toEqual([{ key: "plana-property/general", name: "General" }]);
    }),
  );

  it.effect("fails the probe only when no app can list its desks", () =>
    Effect.gen(function* () {
      const noDesks = fullApp({
        "desks.list": () => {
          throw new Error("Desks are down.");
        },
      });
      const partly = fakeExecutor({ "plana-property": fullApp(), support: noDesks });
      const probe = yield* (yield* partly.tracker).probeCredential(credential);
      expect(probe.scopes).toEqual([
        { key: "plana-property/general", name: "General (Plana Property)" },
      ]);

      const wholly = fakeExecutor({ "plana-property": noDesks, support: noDesks });
      const error = yield* (yield* wholly.tracker).probeCredential(credential).pipe(Effect.flip);
      expect(error.detail).toBe("Desks are down.");
    }),
  );

  it.effect("finds apps again on a refresh or a changed server, not on every probe", () =>
    Effect.gen(function* () {
      const { tracker: make, state } = fakeExecutor({ "plana-property": fullApp() });
      const tracker = yield* make;
      yield* tracker.probeCredential(credential);
      yield* tracker.probeCredential(credential);
      expect(state.searches).toBe(1);
      yield* tracker.probeCredential(credential, { refresh: true });
      expect(state.searches).toBe(2);
      state.fingerprint = "signed in again";
      yield* tracker.probeCredential(credential);
      expect(state.searches).toBe(3);
    }),
  );

  it.effect("lists one desk's cases with the listing's filters", () =>
    Effect.gen(function* () {
      const { tracker, calls } = fakeExecutor({ "plana-property": fullApp() });
      const page = yield* (yield* tracker).listIssues({
        ...target,
        involvement: "all",
        state: "open",
        limit: 25,
        query: " buller ",
        labels: ["bygglov"],
        assignee: "Björn",
        sort: "updated",
      });
      expect(calls.at(-1)).toEqual({
        path: 'tools["plana-property"].cases.list',
        input: {
          desk: "general",
          state: "open",
          sort: "updated",
          limit: 25,
          query: "buller",
          labels: ["bygglov"],
          assignee: "Björn",
        },
      });
      expect(page.nextCursor).toBe("50");
      expect(page.items).toEqual([
        {
          key: "7",
          displayKey: "#7",
          title: "Case 7",
          url: "https://executor.test",
          author: { login: "Anna", name: null, avatarUrl: null },
          state: { category: "open", name: "Open" },
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-02T00:00:00.000Z",
          closedAt: null,
          assignees: [{ login: "Björn", name: null, avatarUrl: null }],
          labels: [{ name: "bygglov", color: null }],
          commentCount: 1,
        },
      ]);
    }),
  );

  it.effect("reads a case with its states, comments and the events T3 knows", () =>
    Effect.gen(function* () {
      const { tracker } = fakeExecutor({ "plana-property": fullApp() });
      const detail = yield* (yield* tracker).getIssue({ ...target, key: "7" });
      expect(detail.states).toEqual([
        { category: "open", name: "Open" },
        { category: "closed", name: "Done", closeReason: "completed" },
      ]);
      expect(detail.comments.map((comment) => comment.body)).toEqual(["Called them."]);
      expect(detail.events).toEqual([
        {
          id: "event-2",
          kind: "labeled",
          actor: null,
          createdAt: "2026-12-02T00:00:00.000Z",
          detail: "bygglov",
        },
      ]);
      expect(detail.viewerPermissions).toEqual({
        setState: true,
        comment: true,
        edit: true,
        labels: true,
        assignees: true,
      });
    }),
  );

  it.effect("refuses to write a case that sits on another desk", () =>
    Effect.gen(function* () {
      const { tracker, calls } = fakeExecutor({
        "plana-property": fullApp({ "cases.get": () => aDetail("7", { desk: "legal" }) }),
      });
      const error = yield* (yield* tracker)
        .comment({ ...target, key: "7", body: "Hello" })
        .pipe(Effect.flip);
      expect(error.reason).toBe("not-found");
      expect(calls.some((call) => call.path.endsWith("cases.comment"))).toBe(false);
    }),
  );

  it.effect("withholds a write the app has no tool for", () =>
    Effect.gen(function* () {
      const { "cases.comment": _comment, ...tools } = fullApp().tools;
      const { tracker } = fakeExecutor({ "plana-property": { name: "Plana Property", tools } });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "7" });
      expect(detail.viewerPermissions.comment).toBe(false);
      const error = yield* api.comment({ ...target, key: "7", body: "Hello" }).pipe(Effect.flip);
      expect(error.detail).toBe("Plana Property has no cases.comment tool.");
    }),
  );

  it.effect("reports an app's refusal in the app's own words", () =>
    Effect.gen(function* () {
      const { tracker } = fakeExecutor({
        "plana-property": fullApp({
          "cases.setState": () => {
            throw new Error('No state named "Paused".');
          },
        }),
      });
      const error = yield* (yield* tracker)
        .setState({ ...target, key: "7", state: "Paused" })
        .pipe(Effect.flip);
      expect(error.detail).toBe('No state named "Paused".');
    }),
  );

  it.effect("is unusable, not merely failing, while no Executor server is chosen", () =>
    Effect.gen(function* () {
      const { tracker } = fakeExecutor({ "plana-property": fullApp() }, { off: true });
      const error = yield* (yield* tracker).probeCredential(credential).pipe(Effect.flip);
      expect(error.reason).toBe("unauthenticated");
    }),
  );
});
