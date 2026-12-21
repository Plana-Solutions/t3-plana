import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type McpAppPageOpened, type ServerSettings } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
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

type ExecuteOpenPage = NonNullable<
  NonNullable<Parameters<typeof createMcpAppPagesAtoms>[2]>["executeOpenPage"]
>;

const setup = (executeOpenPage: ExecuteOpenPage, settings: ServerSettings | null = null) => ({
  atoms: createMcpAppPagesAtoms(
    Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry.EnvironmentRegistry>),
    () => Atom.make<ServerSettings | null>(settings),
    { executeOpenPage },
  ),
  registry: AtomRegistry.make(),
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

const pool = (pageTool: string) =>
  poolKey({ environmentId: ENV_ID, connection: CONNECTION, pageTool });

describe("createMcpAppPagesAtoms openedPage & framePool", () => {
  it.effect(
    "shares a section read with navigation without replacing the current page on hover",
    () =>
      Effect.gen(function* () {
        const pageTool = "property.show_case";
        const args = { desk: "main", key: "A" };
        const section = { ...args, section: "details" };
        const page = makeOpenResult(pageTool, "doc");
        const executeOpenPage = vi.fn<ExecuteOpenPage>(async (_registry, { input }) =>
          AsyncResult.success({
            ...page,
            toolCall: { ...page.toolCall, arguments: input.arguments, readOnlyTools: [pageTool] },
          }),
        );
        const { atoms, registry } = setup(executeOpenPage);
        const descriptor = open(pageTool, { arguments: args });
        try {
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
        } finally {
          registry.dispose();
        }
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
        const executeOpenPage = vi.fn<ExecuteOpenPage>(async (_registry, { input }) => {
          const page = makeOpenResult(input.pageTool, `doc:${input.pageTool}`);
          return AsyncResult.success({
            ...page,
            toolCall: { ...page.toolCall, arguments: input.arguments ?? {} },
          });
        });
        const { atoms, registry } = setup(executeOpenPage, settings);
        try {
          atoms.prefetchPage(registry, {
            environmentId: ENV_ID,
            pageTool: "property.overview",
          });
          atoms.prefetchPage(registry, {
            environmentId: ENV_ID,
            pageTool: "property.show_case",
            arguments: { desk: "general", key: "1" },
          });
          // Both hover requests are still in flight.
          atoms.prefetchPage(registry, {
            environmentId: ENV_ID,
            pageTool: "property.show_files",
          });
          expect(executeOpenPage).toHaveBeenCalledTimes(2);
          expect(registry.get(atoms.framePool)).toHaveLength(0);

          yield* AtomRegistry.getResult(
            registry,
            atoms.openedPage(
              open("property.show_case", { arguments: { desk: "general", key: "1" } }),
            ),
          );
          yield* AtomRegistry.getResult(registry, atoms.openedPage(open("property.overview")));
          expect(executeOpenPage).toHaveBeenCalledTimes(2);
          atoms.prefetchPage(registry, { environmentId: ENV_ID, pageTool: "property.show_files" });
          expect(executeOpenPage).toHaveBeenCalledTimes(3);
          yield* AtomRegistry.getResult(registry, atoms.openedPage(open("property.show_files")));
          expect(executeOpenPage).toHaveBeenCalledTimes(3);
        } finally {
          registry.dispose();
        }
      }),
  );
  it.effect("keeps the newer record in a shared frame when the first open finishes last", () =>
    Effect.gen(function* () {
      const first = Promise.withResolvers<McpAppPageOpened>();
      const pageTool = "property.show_case";
      const record = (key: string) => open(pageTool, { arguments: { desk: "general", key } });
      const result = (key: string) => {
        const page = makeOpenResult(pageTool, "same-document");
        return { ...page, toolCall: { ...page.toolCall, arguments: record(key).arguments } };
      };
      const { atoms, registry } = setup(async (_, { input }) =>
        AsyncResult.success(input.arguments.key === "A" ? await first.promise : result("B")),
      );
      try {
        const a = atoms.openedPage(record("A"));
        registry.mount(a)();
        yield* AtomRegistry.getResult(registry, atoms.openedPage(record("B")));
        first.resolve(result("A"));
        yield* AtomRegistry.getResult(registry, a);
        expect(registry.get(atoms.framePool).map((frame) => frame.toolCall.arguments)).toEqual([
          record("B").arguments,
        ]);
      } finally {
        registry.dispose();
      }
    }),
  );

  it("pools a late answer after switching pages mid-open without firing a duplicate tool call", async () => {
    let resolvePageA!: (value: AsyncResult.AsyncResult<McpAppPageOpened, unknown>) => void;
    const executeOpenPage = vi.fn<ExecuteOpenPage>((_registry, request) => {
      if (request.input.pageTool === "linear.issues") {
        return new Promise<AsyncResult.AsyncResult<McpAppPageOpened, unknown>>((resolve) => {
          resolvePageA = resolve;
        });
      }
      return Promise.resolve(AsyncResult.success(makeOpenResult(request.input.pageTool, "att-b")));
    });
    const { atoms, registry } = setup(executeOpenPage);

    const keyA = open("linear.issues");
    const keyB = open("notion.docs");

    // Subscribe to Page A (starts open), then switch away to Page B before Page A finishes.
    const unsubA = registry.subscribe(atoms.openedPage(keyA), () => {});
    unsubA();
    const unsubB = registry.subscribe(atoms.openedPage(keyB), () => {});

    // Page A finishes late while the user is on Page B.
    resolvePageA(AsyncResult.success(makeOpenResult("linear.issues", "att-a")));
    await vi.waitFor(() => {
      const pool = registry.get(atoms.framePool);
      expect(pool.map((entry) => entry.pageTool).sort()).toEqual(["linear.issues", "notion.docs"]);
    });

    // Returning to Page A reuses the cached atom/pooled frame without a duplicate tool call.
    const unsubA2 = registry.subscribe(atoms.openedPage({ ...keyA, arguments: {} }), () => {});
    expect(executeOpenPage).toHaveBeenCalledTimes(2);

    // Explicit reopen drops Page A from the pool and bumps its reload generation.
    const poolKeyA = pool("linear.issues");
    atoms.reopen(registry, ENV_ID, poolKeyA);
    expect(registry.get(atoms.framePool).map((entry) => entry.pageTool)).toEqual(["notion.docs"]);
    expect(registry.get(atoms.refreshGeneration(poolKeyA))).toBe(1);
    expect(registry.get(atoms.appChanges(ENV_ID))).toBe(1);

    unsubB();
    unsubA2();
    registry.dispose();
  });

  it("reports a Failed outcome without pooling when the RPC fails", async () => {
    const executeOpenPage = vi.fn(() =>
      Promise.resolve(
        AsyncResult.fail(new Error("boom")) as AsyncResult.AsyncResult<McpAppPageOpened, unknown>,
      ),
    );
    const { atoms, registry } = setup(executeOpenPage);
    const key = open("linear.issues");

    const unsub = registry.subscribe(atoms.openedPage(key), () => {});
    await vi.waitFor(() => {
      const result = registry.get(atoms.openedPage(key));
      expect(result._tag).toBe("Success");
      if (result._tag === "Success") {
        expect(result.value).toEqual({ _tag: "Failed", message: "boom" });
      }
    });
    expect(registry.get(atoms.framePool)).toEqual([]);

    unsub();
    registry.dispose();
  });

  it("refreshes an active page in place without changing frameKey on pagesChanged, marks background pages stale until revisited, and bumps appChanges", async () => {
    let callCount = 0;
    const executeOpenPage = vi.fn<ExecuteOpenPage>((_registry, request) => {
      callCount += 1;
      const attachmentId =
        request.input.pageTool === "linear.issues"
          ? callCount >= 4
            ? "att-linear-v2"
            : "att-linear-v1"
          : "att-notion-v1";
      return Promise.resolve(
        AsyncResult.success({
          ...makeOpenResult(request.input.pageTool, attachmentId),
          toolCall: {
            arguments: request.input.arguments,
            result: {
              content: [{ type: "text", text: `call-${callCount}` }],
              isError: false,
            },
          },
        }),
      );
    });
    const { atoms, registry } = setup(executeOpenPage);

    const poolKeyLinear = pool("linear.issues");
    const poolKeyNotion = pool("notion.docs");

    // Open Linear and Notion into the pool.
    const keyLinear0 = open("linear.issues");
    const keyNotion0 = open("notion.docs");

    const unsubOpenLinear0 = registry.subscribe(atoms.openedPage(keyLinear0), () => {});
    const unsubOpenNotion0 = registry.subscribe(atoms.openedPage(keyNotion0), () => {});
    await vi.waitFor(() => {
      expect(registry.get(atoms.framePool)).toHaveLength(2);
    });
    const initialLinearFrame = registry
      .get(atoms.framePool)
      .find((entry) => entry.pageTool === "linear.issues")!;
    const initialLinearFrameKey = frameKey(initialLinearFrame);

    // Make Linear active; Notion is in the background.
    const unsubActiveLinear = registry.subscribe(atoms.activePageTracker(poolKeyLinear), () => {});
    expect(registry.get(atoms.appChanges(ENV_ID))).toBe(0);

    // pagesChanged for "linear" bumps appChanges and refreshes active Linear in place (without evicting it).
    atoms.applyPagesChanged(registry, ENV_ID, { app: "linear" });
    expect(registry.get(atoms.appChanges(ENV_ID))).toBe(1);
    expect(registry.get(atoms.refreshGeneration(poolKeyLinear))).toBe(1);
    expect(registry.get(atoms.refreshGeneration(poolKeyNotion))).toBe(0);
    expect(registry.get(atoms.stalePages)).toEqual([]);
    expect(registry.get(atoms.framePool)).toHaveLength(2);

    // Execute the in-place refresh for Linear (same attachmentId -> same frameKey, updated toolCall).
    const keyLinear1 = open("linear.issues", { refreshGeneration: 1 });
    const unsubOpenLinear1 = registry.subscribe(atoms.openedPage(keyLinear1), () => {});
    await vi.waitFor(() => {
      const updated = registry
        .get(atoms.framePool)
        .find((entry) => entry.pageTool === "linear.issues")!;
      expect(updated.refreshGeneration).toBe(1);
      expect(frameKey(updated)).toBe(initialLinearFrameKey);
      expect(updated.toolCall.result).toEqual({
        content: [{ type: "text", text: "call-3" }],
        isError: false,
      });
    });

    // Switch active page to Notion; Linear is now in the background.
    unsubActiveLinear();
    const unsubActiveNotion = registry.subscribe(atoms.activePageTracker(poolKeyNotion), () => {});

    // pagesChanged for "linear" marks background Linear stale without bumping its refreshGeneration.
    atoms.applyPagesChanged(registry, ENV_ID, { app: "linear" });
    expect(registry.get(atoms.appChanges(ENV_ID))).toBe(2);
    expect(registry.get(atoms.stalePages)).toContain(poolKeyLinear);
    expect(registry.get(atoms.refreshGeneration(poolKeyLinear))).toBe(1);

    // Revisiting Linear clears stale and bumps refreshGeneration to trigger silent refresh.
    unsubActiveNotion();
    registry.refresh(atoms.activePageTracker(poolKeyLinear));
    const unsubActiveLinear2 = registry.subscribe(atoms.activePageTracker(poolKeyLinear), () => {});
    expect(registry.get(atoms.stalePages)).not.toContain(poolKeyLinear);
    expect(registry.get(atoms.refreshGeneration(poolKeyLinear))).toBe(2);

    // When the redeployed document hash changes (att-linear-v2), frameKey changes so iframe swaps.
    const keyLinear2 = open("linear.issues", { refreshGeneration: 2 });
    const unsubOpenLinear2 = registry.subscribe(atoms.openedPage(keyLinear2), () => {});
    await vi.waitFor(() => {
      const updated = registry
        .get(atoms.framePool)
        .find((entry) => entry.pageTool === "linear.issues")!;
      expect(updated.refreshGeneration).toBe(2);
      expect(frameKey(updated)).not.toBe(initialLinearFrameKey);
    });

    unsubOpenLinear0();
    unsubOpenNotion0();
    unsubOpenLinear1();
    unsubOpenLinear2();
    unsubActiveLinear2();
    registry.dispose();
  });

  it("keeps open pages current without refreshing them on a catalog change", async () => {
    const executeOpenPage = vi.fn(() =>
      Promise.resolve(AsyncResult.success(makeOpenResult("linear.issues", "att-linear-v1"))),
    );
    const { atoms, registry } = setup(executeOpenPage);
    const pagePoolKey = pool("linear.issues");
    const unsubOpen = registry.subscribe(atoms.openedPage(open("linear.issues")), () => {});
    await vi.waitFor(() => {
      expect(registry.get(atoms.framePool)).toHaveLength(1);
    });
    const unsubActive = registry.subscribe(atoms.activePageTracker(pagePoolKey), () => {});

    atoms.applyPagesChanged(registry, ENV_ID, { catalog: true });
    expect(registry.get(atoms.appChanges(ENV_ID))).toBe(0);
    expect(registry.get(atoms.refreshGeneration(pagePoolKey))).toBe(0);
    expect(registry.get(atoms.stalePages)).toEqual([]);

    atoms.applyPagesChanged(registry, ENV_ID, { app: "linear" });
    expect(registry.get(atoms.appChanges(ENV_ID))).toBe(1);
    expect(registry.get(atoms.changesFor(ENV_ID, "linear"))).toBe(1);
    expect(registry.get(atoms.changesFor(ENV_ID, "notion"))).toBe(0);
    expect(registry.get(atoms.changesFor(ENV_ID))).toBe(0);
    expect(registry.get(atoms.refreshGeneration(pagePoolKey))).toBe(1);

    unsubOpen();
    unsubActive();
    registry.dispose();
  });
});
