import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  McpAppRequestError,
  type McpAppPageOpened,
  type ServerSettings,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, vi } from "vite-plus/test";

import { frameKey, poolKey } from "./framePool";
import { createMcpAppPagesAtoms } from "./state";

const ENV_ID = EnvironmentId.make("env-1");
const CONNECTION = JSON.stringify(["executor", null]);

function makeOpenResult(pageTool: string, attachmentId: string): McpAppPageOpened {
  return {
    document: {
      attachmentId,
      server: "executor",
      tool: pageTool,
      resourceUri: `ui://${pageTool}`,
    },
    toolCall: {
      arguments: {},
      result: { content: [], isError: false },
    },
  };
}

type ExecuteOpenPage = NonNullable<Parameters<typeof createMcpAppPagesAtoms>[2]>;

const setup = (executeOpenPage: ExecuteOpenPage, settings: ServerSettings | null = null) =>
  Effect.gen(function* () {
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (registry) => Effect.sync(() => registry.dispose()),
    );
    const atoms = createMcpAppPagesAtoms(
      Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry.EnvironmentRegistry>),
      () => Atom.make<ServerSettings | null>(settings),
      executeOpenPage,
    );
    const generation = (pageTool: string) => registry.get(atoms.refreshGeneration(open(pageTool)));
    const visit = (pageTool: string) =>
      AtomRegistry.getResult(
        registry,
        atoms.openedPage(open(pageTool, { refreshGeneration: generation(pageTool) })),
      );
    return { atoms, registry, visit, generation };
  });

const open = (
  pageTool: string,
  overrides: { arguments?: Readonly<Record<string, unknown>>; refreshGeneration?: number } = {},
) => ({
  environmentId: ENV_ID,
  connection: CONNECTION,
  pageTool,
  rowId: null,
  arguments: {},
  refreshGeneration: 0,
  ...overrides,
});

describe("createMcpAppPagesAtoms openedPage & framePool", () => {
  it.effect("gives compact views a separate document without replacing the open page", () =>
    Effect.gen(function* () {
      const tool = "property.show_case";
      const execute = vi.fn<ExecuteOpenPage>((_registry, { input }) =>
        Effect.succeed(makeOpenResult(tool, input.documentId ?? "reused")),
      );
      const { atoms, registry, visit } = yield* setup(execute);
      yield* visit(tool);
      const full = registry.get(atoms.framePool);
      expect(full).toHaveLength(1);
      const compact = yield* AtomRegistry.getResult(
        registry,
        atoms.openedPage({
          ...open(tool),
          inline: true,
          arguments: { desk: "general", key: "1", presentation: "compact" },
        }),
      );
      expect(execute).toHaveBeenCalledTimes(2);
      expect(compact.document.attachmentId).not.toBe("reused");
      expect(compact.document.attachmentId).not.toEqual(full[0]?.document.attachmentId);
      expect(registry.get(atoms.framePool)).toBe(full);
    }),
  );

  it.effect(
    "shares a section read with navigation without replacing the current page on hover",
    () =>
      Effect.gen(function* () {
        const pageTool = "property.show_case";
        const args = { desk: "main", key: "A" };
        const section = { ...args, section: "details" };
        const page = makeOpenResult(pageTool, "doc");
        const executeOpenPage = vi.fn<ExecuteOpenPage>((_registry, { input }) =>
          Effect.succeed({
            ...page,
            toolCall: { ...page.toolCall, arguments: input.arguments, readOnlyTools: [pageTool] },
          }),
        );
        const { atoms, registry } = yield* setup(executeOpenPage);
        const descriptor = open(pageTool, { arguments: args });
        yield* AtomRegistry.getResult(registry, atoms.openedPage(descriptor));
        const before = registry.get(atoms.framePool);
        const hover = (args: Record<string, unknown>) =>
          atoms.prefetchPage(registry, { environmentId: ENV_ID, pageTool, arguments: args });
        hover(args);
        expect(executeOpenPage).toHaveBeenCalledTimes(1);
        hover(section);
        hover(section);
        expect(executeOpenPage).toHaveBeenCalledTimes(2);
        expect(registry.get(atoms.framePool)).toBe(before);
        yield* AtomRegistry.getResult(
          registry,
          atoms.openedPage({ ...descriptor, arguments: { ...section } }),
        );
        expect(executeOpenPage).toHaveBeenCalledTimes(2);
        expect(registry.get(atoms.framePool)[0]?.toolCall.arguments).toEqual(section);
        const next = { ...args, section: "files" };
        hover(next);
        expect(executeOpenPage).toHaveBeenCalledTimes(3);
        atoms.invalidateRows(registry, ENV_ID, "property");
        yield* AtomRegistry.getResult(
          registry,
          atoms.openedPage({ ...descriptor, arguments: next }),
        );
        expect(executeOpenPage).toHaveBeenCalledTimes(4);
      }),
  );
  it.effect(
    "bounds concurrent hover reads, reuses both previews on open and frees slots after completion",
    () =>
      Effect.gen(function* () {
        const settings = {
          mcpAppPages: { server: "executor", hidden: [] },
          mcpServers: {},
        } as unknown as ServerSettings;
        const release = yield* Deferred.make<void>();
        const executeOpenPage = vi.fn<ExecuteOpenPage>((_registry, { input }) => {
          const page = makeOpenResult(input.pageTool, `doc:${input.pageTool}`);
          return Deferred.await(release).pipe(
            Effect.as({ ...page, toolCall: { ...page.toolCall, arguments: input.arguments } }),
          );
        });
        const { atoms, registry } = yield* setup(executeOpenPage, settings);
        const hover = (pageTool: string, args = {}) =>
          atoms.prefetchPage(registry, { environmentId: ENV_ID, pageTool, arguments: args });
        hover("property.overview");
        // A duplicate hover must not consume the other slot.
        hover("property.overview");
        hover("property.show_case", { desk: "general", key: "1" });
        hover("property.show_files");
        expect(executeOpenPage).toHaveBeenCalledTimes(2);
        expect(registry.get(atoms.framePool)).toHaveLength(0);
        yield* Deferred.succeed(release, undefined);

        yield* AtomRegistry.getResult(
          registry,
          atoms.openedPage(
            open("property.show_case", { arguments: { desk: "general", key: "1" } }),
          ),
        );
        yield* AtomRegistry.getResult(registry, atoms.openedPage(open("property.overview")));
        expect(executeOpenPage).toHaveBeenCalledTimes(2);
        hover("property.show_files");
        expect(executeOpenPage).toHaveBeenCalledTimes(3);
        yield* AtomRegistry.getResult(registry, atoms.openedPage(open("property.show_files")));
        expect(executeOpenPage).toHaveBeenCalledTimes(3);
      }),
  );
  it.effect("keeps the newer record in a shared frame when the first open finishes last", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<McpAppPageOpened>();
      const pageTool = "property.show_case";
      const record = (key: string) => open(pageTool, { arguments: { desk: "general", key } });
      const result = (key: string) => {
        const page = makeOpenResult(pageTool, "same-document");
        return { ...page, toolCall: { ...page.toolCall, arguments: record(key).arguments } };
      };
      const { atoms, registry } = yield* setup((_, { input }) =>
        input.arguments.key === "A" ? Deferred.await(first) : Effect.succeed(result("B")),
      );
      const a = atoms.openedPage(record("A"));
      registry.mount(a)();
      yield* AtomRegistry.getResult(registry, atoms.openedPage(record("B")));
      yield* Deferred.succeed(first, result("A"));
      yield* AtomRegistry.getResult(registry, a);
      expect(registry.get(atoms.framePool).map((frame) => frame.toolCall.arguments)).toEqual([
        record("B").arguments,
      ]);
    }),
  );

  it.effect(
    "pools a late answer after switching pages mid-open without firing a duplicate tool call",
    () =>
      Effect.gen(function* () {
        const first = yield* Deferred.make<McpAppPageOpened>();
        const execute = vi.fn<ExecuteOpenPage>((_, { input: { pageTool } }) =>
          pageTool === "linear.issues"
            ? Deferred.await(first)
            : Effect.succeed(makeOpenResult(pageTool, "att-b")),
        );
        const { atoms, registry, visit, generation } = yield* setup(execute);
        const page = open("linear.issues");
        registry.mount(atoms.openedPage(page))();
        yield* visit("notion.docs");
        yield* Deferred.succeed(first, makeOpenResult(page.pageTool, "att-a"));
        yield* visit(page.pageTool);
        expect(registry.get(atoms.framePool).map((frame) => frame.pageTool)).toEqual([
          "notion.docs",
          page.pageTool,
        ]);
        expect(execute).toHaveBeenCalledTimes(2);
        atoms.reopen(registry, ENV_ID, poolKey(page));
        expect(registry.get(atoms.framePool).map((frame) => frame.pageTool)).toEqual([
          "notion.docs",
        ]);
        expect(generation(page.pageTool)).toBe(1);
        expect(registry.get(atoms.appChanges(ENV_ID))).toBe(1);
        yield* visit(page.pageTool);
        expect(execute.mock.calls.at(-1)?.[1].input.reuseCatalog).toBeUndefined();
      }),
  );

  it.effect("reports an RPC failure without pooling the page", () =>
    Effect.gen(function* () {
      const error = new McpAppRequestError({ reason: "unauthorized" });
      const { atoms, registry, visit } = yield* setup(() => Effect.fail(error));
      expect(yield* Effect.flip(visit("linear.issues"))).toBe(error);
      expect(registry.get(atoms.framePool)).toEqual([]);
    }),
  );

  it.effect(
    "refreshes an active page in place without changing frameKey on pagesChanged, marks background pages stale until revisited, and bumps appChanges",
    () =>
      Effect.gen(function* () {
        let document = "v1";
        let calls = 0;
        const execute = vi.fn<ExecuteOpenPage>((_, { input: { pageTool } }) => {
          const page = makeOpenResult(pageTool, document);
          calls += 1;
          return Effect.succeed({
            ...page,
            toolCall: {
              ...page.toolCall,
              result: { content: [{ type: "text", text: `call-${calls}` }] },
            },
          });
        });
        const { atoms, registry, visit, generation } = yield* setup(execute);
        const linear = "linear.issues";
        const frame = () =>
          registry.get(atoms.framePool).find((entry) => entry.pageTool === linear)!;
        yield* visit(linear);
        yield* visit("notion.docs");
        const initial = frameKey(frame());
        atoms.applyPagesChanged(registry, ENV_ID, { app: "linear" });
        expect(registry.get(atoms.appChanges(ENV_ID))).toBe(1);
        expect(generation(linear)).toBe(1);
        expect(generation("notion.docs")).toBe(0);
        expect(registry.get(atoms.framePool)).toHaveLength(2);
        yield* visit(linear);
        expect(frame().refreshGeneration).toBe(1);
        expect(frameKey(frame())).toBe(initial);
        expect(frame().toolCall.result?.content).toEqual([{ type: "text", text: "call-3" }]);

        document = "v2";
        atoms.applyPagesChanged(registry, ENV_ID, { app: "linear" });
        atoms.prefetchPage(registry, { environmentId: ENV_ID, pageTool: linear });
        expect(registry.get(atoms.appChanges(ENV_ID))).toBe(2);
        expect(execute).toHaveBeenCalledTimes(3);
        expect(frame().refreshGeneration).toBe(1);
        yield* visit(linear);
        expect(frame().refreshGeneration).toBe(2);
        expect(frameKey(frame())).not.toBe(initial);
      }),
  );

  it.effect("discards a first open invalidated before the page joined the pool", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<McpAppPageOpened>();
      const page = open("linear.issues");
      const { atoms, registry, generation } = yield* setup(() => Deferred.await(first));
      const pending = atoms.openedPage(page);
      registry.mount(pending)();
      atoms.applyPagesChanged(registry, ENV_ID, {});
      yield* Deferred.succeed(first, makeOpenResult(page.pageTool, "old"));
      yield* AtomRegistry.getResult(registry, pending);
      expect(generation(page.pageTool)).toBe(1);
      expect(registry.get(atoms.framePool)).toEqual([]);
    }),
  );

  it.effect("keeps open pages current without refreshing them on a catalog change", () =>
    Effect.gen(function* () {
      const page = "linear.issues";
      const { atoms, registry, visit, generation } = yield* setup(() =>
        Effect.succeed(makeOpenResult(page, "v1")),
      );
      yield* visit(page);
      atoms.applyPagesChanged(registry, ENV_ID, { catalog: true });
      expect(registry.get(atoms.appChanges(ENV_ID))).toBe(0);
      expect(generation(page)).toBe(0);
      atoms.applyPagesChanged(registry, ENV_ID, { app: "linear" });
      expect(registry.get(atoms.appChanges(ENV_ID))).toBe(1);
      expect(registry.get(atoms.changesFor(ENV_ID, "linear"))).toBe(1);
      expect(registry.get(atoms.changesFor(ENV_ID, "notion"))).toBe(0);
      expect(registry.get(atoms.changesFor(ENV_ID))).toBe(0);
      expect(generation(page)).toBe(1);
    }),
  );
});
