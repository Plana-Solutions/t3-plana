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

it("saving the same answer twice keeps a single entry and preserves edits", async () => {
  const store = documents(randomUUID());
  const answer = {
    ...emptyDraft("Original", [{ type: "md" as const, title: "Part", body: "Original" }]),
    sourceId: "unique",
  };
  const first = await store.saveDocument(answer);
  await store.saveDocument({ ...answer, id: first.id, version: 1, name: "Edited" });
  await store.saveDocument(answer);
  expect(await store.library()).toMatchObject([{ name: "Edited", version: 2 }]);
});

it("reopens legacy form values by original part position and preserves them on save", async () => {
  const store = documents(randomUUID());
  const chart = { type: "html", title: "Chart", body: '<input type="number">' } as const;
  const controls = '["42"]';
  const { id } = await store.saveDocument(
    emptyDraft("Old report", [
      chart,
      // @ts-expect-error Early v1 revisions stored form values in separate JSON parts.
      { type: "json", title: "controls-0", body: "[]" },
      chart,
      // @ts-expect-error The suffix counts all original parts, including JSON.
      { type: "json", title: "controls-2", body: controls },
    ]),
  );
  const revision = await store.getDocument(id, 1);
  const expected = [
    { ...chart, controls: "[]" },
    { ...chart, controls },
  ];
  expect(revision.parts).toEqual(expected);
  await store.saveDocument(revision);
  expect((await store.getDocument(id, 2)).parts).toEqual(expected);
});
