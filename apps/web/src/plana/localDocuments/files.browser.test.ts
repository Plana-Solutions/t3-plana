import { it, expect } from "vite-plus/test";
import { randomUUID } from "~/lib/utils";
import { documents, emptyDraft } from "./files";

it("keeps earlier versions and rejects stale edits without exposing another account's records", async () => {
  const scope = randomUUID();
  const store = documents(scope);
  const original = emptyDraft("Example", [{ type: "md", title: "A", body: "First" }]);
  const { id } = await store.saveDocument(original);
  const version = await store.getDocument(id, 1);
  await documents(scope).saveDocument({ ...version, archived: true });
  await expect(store.saveDocument({ ...version, name: "Stale" })).rejects.toThrow();
  expect((await store.getDocument(id, 1)).archived).toBe(false);
  expect(await store.library()).toMatchObject([{ id, archived: true, version: 2 }]);
  expect(await documents(randomUUID()).library()).toEqual([]);
});
