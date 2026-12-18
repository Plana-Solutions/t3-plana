import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { randomUUID } from "~/lib/utils";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import { readThreadTurnItems } from "~/state/entities";
import type { Source } from "./LocalDocumentsButton";

export type DocumentProject = { app?: string; desk: string; key: string; title: string };
// The browser library already scopes legacy desk:key links to its primary app.
export const projectLink = ({ app, desk, key }: Omit<DocumentProject, "title">, primary?: string) =>
  app && app !== primary
    ? "c:" + [app, desk, key].map(encodeURIComponent).join("/")
    : "c:" + desk + ":" + key;

export function projectLabel(id: string) {
  const value = id.slice(2);
  const parts = value.includes(":")
    ? value.split(":")
    : value.split("/").map(safeDecodeURIComponent);
  const key = parts.pop();
  return [parts.join(" · "), "#" + key].filter(Boolean).join(" · ");
}

export type Part = { type: "html" | "md"; title: string; body: string; controls?: string };
export type Entry = {
  id: string;
  name: string;
  version: number;
  archived: boolean;
  time: number;
  links: string[];
  files: { title: string; type: Part["type"] | "json" }[];
};
export type Draft = Pick<Entry, "name" | "links" | "archived" | "version"> & {
  id?: string;
  sourceId?: string;
  parts: Part[];
};

export function originatingThread(source: Source) {
  const { thread, environmentId } = source;
  if (!thread || thread.environmentId !== environmentId) return null;
  const origin = readThreadTurnItems(thread).find(({ item }) =>
    source.kind === "answer"
      ? item.type === "assistant_message" && item.messageId === source.messageId
      : item.type === "dynamic_tool" &&
        htmlRenderFromToolItem(item)?.attachmentId === source.attachmentId,
  );
  return origin ? { environmentId, threadId: origin.sourceThreadId } : thread;
}

export function attachments(source: Source) {
  if (source.kind === "html") return [source];
  if (source.kind !== "answer" || !source.thread || !source.run) return [];
  return readThreadTurnItems(source.thread).flatMap(({ item }) => {
    if (item.type !== "dynamic_tool" || item.runId !== source.run || item.status !== "completed")
      return [];
    const ref = htmlRenderFromToolItem(item);
    return ref ? [ref] : [];
  });
}

// Keep the index separate so opening the library never loads HTML or embedded images.
function transact<T>(
  scope: string,
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction, done: (result: T) => void) => void,
) {
  return new Promise<T>((resolve, reject) => {
    const request = indexedDB.open("plana-working-documents:" + scope, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("latest", { keyPath: "id" });
      request.result.createObjectStore("versions", { keyPath: ["id", "version"] });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(["latest", "versions"], mode);
      db.close();
      let result: T;
      tx.onabort = () =>
        reject(tx.error ?? Error(m(msg("The document has changed. Open the latest version."))));
      tx.oncomplete = () => {
        resolve(result);
      };
      work(tx, (v) => {
        result = v;
      });
    };
  });
}

export function documents(scope: string) {
  return {
    library: () =>
      transact<Entry[]>(scope, "readonly", (tx, done) => {
        const read = tx.objectStore("latest").getAll();
        read.onsuccess = () => done((read.result as Entry[]).sort((a, b) => b.time - a.time));
      }),
    getDocument: (id: string, version: number) =>
      transact<Entry & Draft>(scope, "readonly", (tx, done) => {
        const read = tx.objectStore("versions").get([id, version]);
        read.onsuccess = () => {
          if (!read.result) return tx.abort();
          // Older local revisions stored controls in separate JSON entries by original array position.
          const parts: (Part | { type: "json"; title: string; body: string })[] = read.result.parts;
          const controls = new Map(
            parts.filter((p) => p.type === "json").map((p) => [p.title, p.body]),
          );
          done({
            ...read.result,
            parts: parts.flatMap((p, i) => {
              if (p.type === "json") return [];
              const state = controls.get("controls-" + i);
              return state && p.type === "html" ? [{ ...p, controls: state }] : [p];
            }),
          });
        };
      }),
    saveDocument: (draft: Draft) =>
      transact<Entry>(scope, "readwrite", (tx, done) => {
        const id = draft.id ?? draft.sourceId ?? randomUUID();
        const index = tx.objectStore("latest");
        const read = index.get(id);
        read.onsuccess = () => {
          if (draft.sourceId && !draft.id && read.result) {
            if (read.result.archived) return tx.abort();
            done(read.result);
            return;
          }
          if (draft.id && (read.result?.version ?? 0) !== draft.version) {
            tx.abort();
            return;
          }
          const record = {
            id,
            name: draft.name.trim(),
            links: draft.links,
            archived: draft.archived,
            time: Date.now(),
            version: (read.result?.version ?? 0) + 1,
            files: draft.parts.map(({ type, title }) => ({ type, title })),
          };
          tx.objectStore("versions").add({ ...record, parts: draft.parts });
          index.put(record);
          done(record);
        };
      }),
  };
}

export const emptyDraft = (name: string, parts: Part[]): Draft => ({
  name,
  parts,
  links: [],
  archived: false,
  version: 0,
});
export const titleFor = (text: string) =>
  text
    .trim()
    .split("\n")[0]
    ?.replace(/^[#*\s]+|\*+$/g, "")
    .slice(0, 110);

export function partKey(parts: Part[], part: Part) {
  const occurrence = parts
    .slice(0, parts.indexOf(part))
    .filter((p) => p.type === part.type && p.title === part.title).length;
  return JSON.stringify([part.type, part.title, occurrence]);
}
