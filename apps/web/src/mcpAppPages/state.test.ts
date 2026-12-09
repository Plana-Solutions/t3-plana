import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type McpAppPageOpened, type ServerSettings } from "@t3tools/contracts";

type McpAppOpenPageResult = McpAppPageOpened;
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { poolKey } from "./framePool";
import { createMcpAppPagesAtoms, encodeMcpAppPageOpenKey } from "./state";

const ENV_ID = EnvironmentId.make("env-1");
const CONNECTION = JSON.stringify(["executor", null]);

function makeOpenResult(pageTool: string, attachmentId: string): McpAppOpenPageResult {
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

describe("createMcpAppPagesAtoms openedPage & framePool", () => {
  it("pools a late answer after switching pages mid-open without firing a duplicate tool call", async () => {
    let resolvePageA!: (value: AsyncResult.AsyncResult<McpAppOpenPageResult, unknown>) => void;
    const executeOpenPage = vi.fn(
      (
        _registry: AtomRegistry.AtomRegistry,
        request: {
          readonly environmentId: EnvironmentId;
          readonly input: {
            readonly pageTool: string;
            readonly arguments: Readonly<Record<string, unknown>>;
          };
        },
      ) => {
        if (request.input.pageTool === "linear.issues") {
          return new Promise<AsyncResult.AsyncResult<McpAppOpenPageResult, unknown>>((resolve) => {
            resolvePageA = resolve;
          });
        }
        return Promise.resolve(
          AsyncResult.success(makeOpenResult(request.input.pageTool, "att-b")),
        );
      },
    );

    const runtime = Atom.runtime(
      Layer.empty as Layer.Layer<EnvironmentRegistry.EnvironmentRegistry>,
    );
    const atoms = createMcpAppPagesAtoms(runtime, () => Atom.make<ServerSettings | null>(null), {
      executeOpenPage,
    });
    const registry = AtomRegistry.make();

    const keyA = encodeMcpAppPageOpenKey({
      environmentId: ENV_ID,
      connection: CONNECTION,
      pageTool: "linear.issues",
      rowId: null,
      arguments: {},
      reloadGeneration: 0,
    });
    const keyB = encodeMcpAppPageOpenKey({
      environmentId: ENV_ID,
      connection: CONNECTION,
      pageTool: "notion.docs",
      rowId: null,
      arguments: {},
      reloadGeneration: 0,
    });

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
    const unsubA2 = registry.subscribe(atoms.openedPage(keyA), () => {});
    expect(executeOpenPage).toHaveBeenCalledTimes(2);

    // Explicit reopen drops Page A from the pool and bumps its reload generation.
    const poolKeyA = poolKey({
      environmentId: ENV_ID,
      connection: CONNECTION,
      pageTool: "linear.issues",
    });
    atoms.reopen(registry, poolKeyA);
    expect(registry.get(atoms.framePool).map((entry) => entry.pageTool)).toEqual(["notion.docs"]);
    expect(registry.get(atoms.reloadGeneration(poolKeyA))).toBe(1);

    unsubB();
    unsubA2();
    registry.dispose();
  });

  it("reports a Failed outcome without pooling when the RPC fails", async () => {
    const executeOpenPage = vi.fn(() =>
      Promise.resolve(
        AsyncResult.fail(new Error("boom")) as AsyncResult.AsyncResult<
          McpAppOpenPageResult,
          unknown
        >,
      ),
    );
    const runtime = Atom.runtime(
      Layer.empty as Layer.Layer<EnvironmentRegistry.EnvironmentRegistry>,
    );
    const atoms = createMcpAppPagesAtoms(runtime, () => Atom.make<ServerSettings | null>(null), {
      executeOpenPage,
    });
    const registry = AtomRegistry.make();
    const key = encodeMcpAppPageOpenKey({
      environmentId: ENV_ID,
      connection: CONNECTION,
      pageTool: "linear.issues",
      rowId: null,
      arguments: {},
      reloadGeneration: 0,
    });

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
});
