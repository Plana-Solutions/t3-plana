import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { assert, describe, expect, it, vi } from "vite-plus/test";

import {
  caseDisplayKey,
  decodeProjectFileAccess,
  caseIssueKey,
  openProjectView,
  ROOT_VIEW,
  type ProjectCase,
} from "./projectSidebar.logic";
import { DraftId } from "../composerDraftStore";
import { createMemoryStorage } from "../lib/storage";
import { appTool, projectFilesRead, planaSidebarView, enterPlanaPage } from "./projectSidebarState";

const environmentId = EnvironmentId.make("env-1");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));
const project: ProjectCase = {
  key: "2",
  title: "Viby – detaljplan etapp 2",
  desk: "general",
  state: { name: "Open", category: "open" },
  properties: [{ id: "p1", title: "Viby 19:3" }],
};
const link = {
  threadRef,
  projectId: ProjectId.make("hidden-project"),
  key: caseIssueKey("property-base", project),
  url: "https://app.example/env-1/pages/property-base.show_case",
  displayKey: caseDisplayKey(project),
  title: project.title,
};

describe("Plana project sidebar", () => {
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

  it("shares the frame's first file page with the sidebar and keeps later pages separate", () => {
    const page = "property-base.show_case";
    const tool = "property-base.show_files";
    const args = { desk: project.desk, caseKey: project.key };
    const first = projectFilesRead(environmentId, page, tool, { ...args, cursor: undefined });
    assert.isDefined(first);
    const later = projectFilesRead(environmentId, page, tool, { ...args, cursor: "next" });
    assert.isDefined(later);
    expect(later).not.toBe(first);
    const listing = { items: [{ name: "plan.pdf" }], nextCursor: "next" };
    const registry = AtomRegistry.make({
      initialValues: [
        [first, AsyncResult.success({ structuredContent: listing }), { skipInitialRun: true }],
      ],
    });
    try {
      expect(registry.get(appTool(environmentId, page, tool, args))).toMatchObject({
        _tag: "Success",
        value: listing,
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

  it("recovers an interrupted project send and respects a cleared link across tabs", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const draftId = DraftId.make("saved");
      const ref = scopeProjectRef(environmentId, link.projectId);
      storage.setItem(
        "plana:case-links:pending:v1",
        JSON.stringify([
          { link: { ...link, title: "" }, requestedAt: 1 },
          { link: { ...link, projectId: "other", title: "Wrong workspace" }, requestedAt: 1 },
          { link, requestedAt: 1 },
        ]),
      );
      storage.setItem(
        "t3code:composer-drafts:v1",
        JSON.stringify({
          version: 9,
          state: {
            draftsByThreadKey: { [draftId]: { prompt: "Continue this project" } },
            draftThreadsByThreadKey: {
              [draftId]: { ...ref, threadId: threadRef.threadId, promotedTo: threadRef },
            },
          },
        }),
      );
      const { useComposerDraftStore } = await import("../composerDraftStore");
      const store = useComposerDraftStore.getState();
      const issue = () => store.getDraftSession(draftId)?.initialIssue;
      expect(issue()).toMatchObject({ ...link.key, title: project.title });
      store.setDraftThreadContext(draftId, { branch: "main" });
      window.dispatchEvent(new Event("beforeunload"));
      storage.removeItem("plana:case-links:pending:v1");
      await useComposerDraftStore.persist.rehydrate();
      expect(issue()).toMatchObject({ ...link.key, title: project.title });
      vi.resetModules();
      const staleTab = (await import("../composerDraftStore")).useComposerDraftStore.getState();
      const selected = issue()!;
      store.setProjectDraftThreadId(ref, draftId, { initialIssue: null });
      window.dispatchEvent(new Event("beforeunload"));
      staleTab.setDraftThreadContext(draftId, { branch: "other" });
      window.dispatchEvent(new Event("beforeunload"));
      await useComposerDraftStore.persist.rehydrate();
      expect(store.getDraftSession(draftId)?.branch).toBe("other");
      expect(issue()).toBeUndefined();
      store.setDraftThreadContext(draftId, { branch: "feature" });
      window.dispatchEvent(new Event("beforeunload"));
      staleTab.setProjectDraftThreadId(ref, draftId, { initialIssue: { ...selected } });
      window.dispatchEvent(new Event("beforeunload"));
      await useComposerDraftStore.persist.rehydrate();
      expect(issue()).toEqual(selected);
      expect(store.getDraftSession(draftId)?.branch).toBe("feature");
      staleTab.setProjectDraftThreadId(ref, draftId, {
        initialIssue: null,
        branch: "other",
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
        workspaceExplicit: true,
      });
      window.dispatchEvent(new Event("beforeunload"));
      await useComposerDraftStore.persist.rehydrate();
      expect(store.getDraftSession(draftId)?.branch).toBe("other");
      expect(issue()).toBeUndefined();
      expect(store.getComposerDraft(draftId)?.prompt).toBe("Continue this project");
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
