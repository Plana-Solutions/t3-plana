import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { clearCachedSidebar, sidebarCacheKey, useCacheSidebarValue } from "./sidebarCache";

vi.mock("./startingLook", () => ({ STARTING_LOOK: {} }));

const env = EnvironmentId.make("cache-test");
const list = sidebarCacheKey(env, "app.properties.list", {});
const detail = sidebarCacheKey(env, "app.cases.get", { key: "1" });

function Write({ cacheKey, value }: { cacheKey: string; value: string }) {
  useCacheSidebarValue(cacheKey, value);
  return null;
}

it("prunes warm entries without reparsing the list and revalidates it after clearing", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => clearCachedSidebar(env));
  await using screen = await render(<Write cacheKey={list} value="properties" />);
  const raw = sessionStorage.getItem(list)!;
  using parse = vi.spyOn(JSON, "parse");
  await screen.rerender(<Write cacheKey={detail} value="first" />);
  expect(parse).not.toHaveBeenCalledWith(raw);
  expect(sessionStorage.getItem(list)).toBe(raw);

  clearCachedSidebar(env);
  expect(sessionStorage.getItem(list)).toBeNull();
  sessionStorage.setItem(list, raw);
  await screen.rerender(<Write cacheKey={detail} value="second" />);
  expect(parse).toHaveBeenCalledWith(raw);
});

it("evicts expired or corrupt replacements despite a previously fresh timestamp", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => clearCachedSidebar(env));
  await using screen = await render(<Write cacheKey={list} value="properties" />);
  sessionStorage.setItem(list, JSON.stringify({ savedAt: 0, value: "expired" }));
  await screen.rerender(<Write cacheKey={detail} value="first" />);
  expect(sessionStorage.getItem(list)).toBeNull();

  await screen.rerender(<Write cacheKey={list} value="fresh" />);
  sessionStorage.setItem(list, "{");
  await screen.rerender(<Write cacheKey={detail} value="second" />);
  expect(sessionStorage.getItem(list)).toBeNull();
});
