import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { assert, describe, expect, it } from "vite-plus/test";

import {
  caseDisplayKey,
  decodeProjectFileAccess,
  caseIssueKey,
  openProjectView,
  ROOT_VIEW,
  type ProjectCase,
} from "./projectSidebar.logic";
import { migrateCaseLinks } from "./migrateCaseLinks";
import {
  DraftId,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../composerDraftStore";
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

  it("restores a legacy project link only on its own draft and clears it on reuse", () => {
    const draftId = DraftId.make("saved");
    const ref = scopeProjectRef(environmentId, ProjectId.make("hidden-project"));
    const store = useComposerDraftStore.getState();
    const key = caseIssueKey("property-base", project);
    const link = {
      threadRef,
      projectId: ref.projectId,
      key,
      url: "https://app.example/cases/2",
      displayKey: caseDisplayKey(project),
      title: project.title,
    };
    const storage = createMemoryStorage();
    storage.setItem(
      "plana:case-links:pending:v1",
      JSON.stringify([null, { link, requestedAt: 1 }]),
    );
    store.setProjectDraftThreadId(ref, draftId, { threadId: threadRef.threadId });
    try {
      const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
      const other = { ...persisted.draftThreadsByThreadKey[draftId]!, environmentId: "other" };
      migrateCaseLinks({ ...persisted.draftThreadsByThreadKey, other }, storage);
      expect(other.initialIssue).toBeUndefined();
      const merge = useComposerDraftStore.persist.getOptions().merge!;
      useComposerDraftStore.setState(merge(persisted, useComposerDraftStore.getState()));
      store.setDraftThreadContext(draftId, { branch: "main" });
      expect(store.getDraftSession(draftId)?.initialIssue).toEqual({
        ...key,
        url: link.url,
        displayKey: "#2",
        title: project.title,
      });
      store.setProjectDraftThreadId(ref, draftId, { initialIssue: null });
      expect(store.getDraftSession(draftId)?.initialIssue).toBeUndefined();
    } finally {
      store.clearDraftThread(draftId);
    }
  });
});
