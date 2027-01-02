import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId, ThreadId, type ThreadIssueLink } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { assert, describe, expect, it, vi } from "vite-plus/test";

import {
  caseDisplayKey,
  decodeProjectCase,
  decodeProjectCases,
  legacyProjectLink,
  decodeProjectFileAccess,
  caseIssueKey,
  openProjectView,
  ROOT_VIEW,
  type ProjectCase,
} from "./projectSidebar.logic";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { createMemoryStorage } from "../lib/storage";
import { mcpAppEnvironment } from "../state/mcpApps";
import { sidebarCacheKey, writeSidebarCacheValue } from "./sidebarCache";
import {
  appTool,
  showMoreItems,
  saveAssessment,
  projectFilesRead,
  createCaseLinkAtoms,
  MAX_CASE_LINK_ATTEMPTS,
  PENDING_CASE_LINK_TTL_MS,
  planaSidebarView,
  enterPlanaPage,
  type PendingCaseLink,
} from "./projectSidebarState";

const environmentId = EnvironmentId.make("env-1");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));
const project: ProjectCase = {
  key: "2",
  title: "Viby – detaljplan etapp 2",
  desk: "general",
  state: { name: "Open", category: "open" },
  properties: [{ id: "p1", title: "Viby 19:3" }],
};
const link: PendingCaseLink = {
  threadRef,
  projectId: ProjectId.make("hidden-project"),
  key: caseIssueKey("property-base", project),
  url: "https://app.example/env-1/pages/property-base.show_case",
  displayKey: caseDisplayKey(project),
  title: project.title,
};

const newChatShell = () =>
  Atom.make<{ readonly issues?: ReadonlyArray<ThreadIssueLink> } | null>(null).pipe(Atom.keepAlive);
const succeed = () =>
  vi.fn((_registry: AtomRegistry.AtomRegistry, _link: PendingCaseLink) =>
    Promise.resolve(AsyncResult.success(undefined)),
  );

describe("Plana project sidebar", () => {
  it("keeps projects available when an app returns malformed optional shortcuts", () => {
    const valid = { label: "Review", modelContext: { action: "review" } };
    const item = {
      ...project,
      chatShortcuts: [
        { ...valid, label: "" },
        { ...valid, modelContext: { text: "a".repeat(17_000) } },
        { ...valid, icon: null },
      ],
    };
    const expected = [{ ...project, chatShortcuts: [valid] }];
    expect(decodeProjectCase(item)).toEqual(expected);
    expect(decodeProjectCases({ items: [item] })).toEqual(expected);
    expect(decodeProjectCase({ ...project, chatShortcuts: null })).toEqual([project]);
    expect(legacyProjectLink("app.show_case", { view: "case", case: item })).toEqual({
      title: project.title,
      arguments: { desk: project.desk, key: project.key },
    });
  });

  it("only parses reordered cache entries during pruning and expires both formats together", () => {
    const entries = new Map<string, string>();
    const store: Storage = {
      get length() {
        return entries.size;
      },
      key: (index) => [...entries.keys()][index] ?? null,
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
      removeItem: (key) => entries.delete(key),
      clear: () => entries.clear(),
    };
    const current = sidebarCacheKey(environmentId, "current", {});
    const reordered = sidebarCacheKey(environmentId, "reordered", {});
    const fresh = sidebarCacheKey(environmentId, "fresh", {});
    const savedAt = 1_700_000_000_000;
    const expires = savedAt + 30 * 60 * 1000;
    writeSidebarCacheValue(store, current, "result", savedAt);
    const raw = store.getItem(current);
    assert.isString(raw);
    const fallback = JSON.stringify({ value: "result", savedAt });
    store.setItem(reordered, fallback);

    using parse = vi.spyOn(JSON, "parse");
    writeSidebarCacheValue(store, fresh, "new", expires - 1);
    expect(store.getItem(current)).toBe(raw);
    expect(store.getItem(reordered)).toBe(fallback);
    expect(parse).toHaveBeenCalledWith(fallback);
    writeSidebarCacheValue(store, fresh, "new", expires);
    expect(parse).not.toHaveBeenCalledWith(raw);
    expect(store.getItem(current)).toBeNull();
    expect(store.getItem(reordered)).toBeNull();
    expect(store.getItem(fresh)).not.toBeNull();
  });

  it("uses only the selected object and project for file previews and composer context", () => {
    const path = "projects/case-1/outputs/Förslag 2.md";
    const file = { desk: "general", caseKey: "1", key: `orgs/org-1/${path}` };
    const grant = {
      url: "https://files.example/grant",
      sandboxPath: path,
      modelContext: { ...file, name: "Förslag 2.md" },
    };
    expect(decodeProjectFileAccess(grant, file)).toEqual(grant);
    expect(decodeProjectFileAccess({ ...grant, url: "javascript:alert(1)" }, file)).toBeNull();
    expect(decodeProjectFileAccess(grant, { ...file, caseKey: "2" })?.modelContext).toBeNull();
    for (const sandboxPath of [
      "/etc/passwd",
      "files/../secret",
      "files/a\\b",
      "files//b",
      "other/a",
    ]) {
      expect(
        decodeProjectFileAccess(
          { ...grant, sandboxPath },
          { ...file, key: `orgs/org-1/${sandboxPath}` },
        )?.sandboxPath,
      ).toBeNull();
    }
    expect(
      decodeProjectFileAccess({ ...grant, sandboxPath: "outputs/Förslag 2.md" }, file)?.sandboxPath,
    ).toBeNull();
  });

  it("recovers a missing assessment on reopen and reconciles a lost save response", async () => {
    const registry = AtomRegistry.make();
    const input = {
      desk: "bygglov",
      key: "2",
      assessmentId: "initial-a",
      assessment: "Findings",
      expectedRevision: 0,
    } as const;
    const writes: unknown[] = [];
    const tool = vi
      .spyOn(mcpAppEnvironment.callTool, "run")
      .mockImplementation((_registry, request) => {
        if ("name" in request.input && request.input.name === "municipal-dev.assessments.save") {
          writes.push(request.input.arguments);
          return Effect.succeed({ content: [], isError: true });
        }
        const items = writes.length ? [{ ...input, persisted: true }] : [];
        return Effect.succeed({ content: [], structuredContent: { items } });
      });
    try {
      expect(await saveAssessment(registry, environmentId, input, false)).toBe(true);
      expect(await saveAssessment(registry, environmentId, input, false)).toBe(true);
      expect(writes).toEqual([input]);
    } finally {
      tool.mockRestore();
      registry.dispose();
    }
  });

  it("shares the frame's first file page with the sidebar and keeps later pages separate", () => {
    const page = "property-base.show_case";
    const tool = "property-base.show_files";
    const args = { desk: project.desk, caseKey: project.key };
    const first = projectFilesRead(environmentId, page, tool, { ...args, cursor: undefined });
    assert.isDefined(first);
    const later = projectFilesRead(environmentId, page, tool, { ...args, cursor: "next" });
    assert.isDefined(later);
    expect(later).not.toBe(first);
    const listing = {
      items: [{ name: "plan.pdf" }],
      nextCursor: "next",
      supportsPropertyUpdates: true,
    };
    const second = { items: [{ name: "map.pdf" }] };
    const registry = AtomRegistry.make({
      initialValues: [
        [first, AsyncResult.success({ structuredContent: listing }), { skipInitialRun: true }],
        [later, AsyncResult.success({ structuredContent: second }), { skipInitialRun: true }],
      ],
    });
    try {
      expect(registry.get(appTool(environmentId, page, tool, args))).toMatchObject({
        _tag: "Success",
        value: listing,
      });
      showMoreItems(registry, environmentId, page, tool, args);
      expect(registry.get(appTool(environmentId, page, tool, args))).toMatchObject({
        _tag: "Success",
        value: { items: [...listing.items, ...second.items], supportsPropertyUpdates: true },
      });
    } finally {
      registry.dispose();
    }
  });

  it("drills into a project and back, without carrying the case to another environment or app", () => {
    const registry = AtomRegistry.make();
    const view = planaSidebarView(environmentId, "property-base");
    registry.set(view, openProjectView(project));
    expect(registry.get(view)).toEqual({
      _tag: "project",
      desk: project.desk,
      caseKey: "2",
      title: project.title,
    });
    expect(registry.get(planaSidebarView(EnvironmentId.make("env-2"), "property-base"))).toEqual(
      ROOT_VIEW,
    );
    expect(registry.get(planaSidebarView(environmentId, "other-app"))).toEqual(ROOT_VIEW);
    enterPlanaPage(registry, environmentId, "property-base.show_property", { id: "p1" });
    expect(registry.get(view)).toEqual(openProjectView(project));
    enterPlanaPage(registry, environmentId, "property-base.show_case", {
      desk: "bygglov",
      key: "2",
    });
    expect(registry.get(view)).toMatchObject({ _tag: "project", desk: "bygglov", caseKey: "2" });
    enterPlanaPage(registry, environmentId, "property-base.show_files", {
      desk: "general",
      caseKey: "7",
    });
    expect(registry.get(view)).toMatchObject({ _tag: "project", desk: "general", caseKey: "7" });
    enterPlanaPage(registry, environmentId, "property-base.overview", {});
    expect(registry.get(view)).toEqual({ _tag: "root" });
    enterPlanaPage(registry, environmentId, "journal.history", {
      project: { app: "property-base", desk: "general", key: "4" },
    });
    expect(registry.get(view)).toMatchObject({ _tag: "project", desk: "general", caseKey: "4" });
  });

  it("links a chat started in a project to its case once the chat exists, and only once", async () => {
    const shell = newChatShell();
    const linkCase = succeed();
    const links = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      linkCase,
      storage: createMemoryStorage(),
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(links.watcher);

    links.request(registry, link);
    expect(linkCase).not.toHaveBeenCalled();

    registry.set(shell, { issues: [] });
    expect(linkCase).toHaveBeenCalledTimes(1);
    await linkCase.mock.results[0]?.value;
    expect(linkCase.mock.calls[0]?.[1]).toEqual(link);
    expect(link.key).toEqual({
      tracker: "executor",
      host: "executor",
      scope: "property-base/general",
      key: "2",
    });
    expect(registry.get(links.pending)).toEqual([]);

    registry.set(shell, { issues: [] });
    expect(linkCase).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("does not clear a replacement draft link when the previous command completes", async () => {
    const shell = newChatShell();
    const first = Promise.withResolvers<AsyncResult.Success<undefined>>();
    const linkCase = succeed().mockImplementationOnce(() => first.promise);
    const links = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      linkCase,
      storage: createMemoryStorage(),
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(links.watcher);
    links.request(registry, link);
    registry.set(shell, { issues: [] });
    expect(linkCase).toHaveBeenCalledOnce();
    registry.set(shell, null);
    const replacement = { ...link, key: caseIssueKey("another-app", project) };
    links.request(registry, replacement);
    first.resolve(AsyncResult.success(undefined));
    await first.promise;
    expect(links.forDraft(registry, threadRef, link.projectId)).toEqual(replacement);
    unmount();
  });

  it("keeps a link whose command failed and links on the chat's next update", async () => {
    const shell = newChatShell();
    const linkCase = vi
      .fn(
        (
          _registry: AtomRegistry.AtomRegistry,
          _link: PendingCaseLink,
        ): Promise<AtomCommandResult<unknown, unknown>> =>
          Promise.resolve(AsyncResult.success(undefined)),
      )
      .mockImplementationOnce(() => Promise.resolve(AsyncResult.failure(Cause.fail("offline"))));
    const links = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      linkCase,
      storage: createMemoryStorage(),
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(links.watcher);
    links.request(registry, link);

    registry.set(shell, { issues: [] });
    await linkCase.mock.results[0]?.value;
    expect(registry.get(links.pending).map((entry) => entry.link)).toEqual([link]);

    registry.set(shell, { issues: [] });
    expect(linkCase).toHaveBeenCalledTimes(2);
    await linkCase.mock.results[1]?.value;
    expect(registry.get(links.pending)).toEqual([]);
    unmount();
  });

  it("stops retrying a link after repeated failures until it is requested again", async () => {
    const shell = newChatShell();
    const linkCase = vi.fn(
      (
        _registry: AtomRegistry.AtomRegistry,
        _link: PendingCaseLink,
      ): Promise<AtomCommandResult<unknown, unknown>> => Promise.reject(new Error("offline")),
    );
    const links = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      linkCase,
      storage: createMemoryStorage(),
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(links.watcher);
    links.request(registry, link);

    for (let attempt = 0; attempt < MAX_CASE_LINK_ATTEMPTS + 2; attempt++) {
      registry.set(shell, { issues: [] });
      await linkCase.mock.results.at(-1)?.value.catch(() => undefined);
    }
    expect(linkCase).toHaveBeenCalledTimes(MAX_CASE_LINK_ATTEMPTS);
    expect(registry.get(links.pending)).toHaveLength(1);

    linkCase.mockResolvedValue(AsyncResult.success(undefined));
    links.request(registry, link);
    registry.set(shell, { issues: [] });
    expect(linkCase).toHaveBeenCalledTimes(MAX_CASE_LINK_ATTEMPTS + 1);
    unmount();
  });

  it("keeps a pending link across a reload until the chat exists", async () => {
    const storage = createMemoryStorage();
    let now = 1_000;
    const beforeReload = createCaseLinkAtoms({
      threadShellAtom: newChatShell,
      linkCase: succeed(),
      storage,
      now: () => now,
    });
    beforeReload.request(AtomRegistry.make(), link);

    const shell = newChatShell();
    const linkCase = succeed();
    const afterReload = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      linkCase,
      storage,
      now: () => now,
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(afterReload.watcher);
    expect(registry.get(afterReload.pending)).toHaveLength(1);

    registry.set(shell, { issues: [] });
    expect(linkCase).toHaveBeenCalledExactlyOnceWith(registry, link);
    await linkCase.mock.results[0]?.value;
    expect(registry.get(afterReload.pending)).toEqual([]);
    unmount();

    beforeReload.request(AtomRegistry.make(), link);
    now += PENDING_CASE_LINK_TTL_MS + 1;
    const draftId = DraftId.make("saved");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(environmentId, link.projectId), draftId, {
      threadId: threadRef.threadId,
    });
    store.setPrompt(draftId, "Continue this project");
    const restored = createCaseLinkAtoms({
      threadShellAtom: newChatShell,
      linkCase: succeed(),
      storage,
      now: () => now,
    });
    try {
      expect(restored.forDraft(AtomRegistry.make(), threadRef, link.projectId)).toEqual(link);
    } finally {
      store.clearDraftThread(draftId);
    }
    expect(AtomRegistry.make().get(restored.pending)).toEqual([]);
  });
});
