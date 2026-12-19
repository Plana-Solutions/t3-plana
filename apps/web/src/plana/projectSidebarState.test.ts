import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type ThreadIssueLink } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { assert, describe, expect, it } from "vite-plus/test";

import {
  caseDisplayKey,
  decodeProjectFileAccess,
  caseIssueKey,
  openProjectView,
  ROOT_VIEW,
  type ProjectCase,
} from "./projectSidebar.logic";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { createMemoryStorage } from "../lib/storage";
import {
  appTool,
  projectFilesRead,
  createCaseLinkAtoms,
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
const issueLink = ({
  key,
  url,
  displayKey,
  title,
  projectId,
}: PendingCaseLink): ThreadIssueLink => ({
  ...key,
  url,
  displayKey,
  title,
  projectId,
  source: "manual",
  linkedAt: "2026-12-01T00:00:00.000Z",
});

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

  it("keeps a chat's case link until the created chat carries it", () => {
    const shell = newChatShell();
    const links = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      storage: createMemoryStorage(),
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(links.watcher);

    links.request(registry, link);
    expect(links.forDraft(registry, threadRef, link.projectId)).toEqual(link);
    expect(link.key).toEqual({
      tracker: "executor",
      host: "executor",
      scope: "property-base/general",
      key: "2",
    });

    registry.set(shell, { issues: [] });
    expect(registry.get(links.pending).map((entry) => entry.link)).toEqual([link]);

    registry.set(shell, { issues: [issueLink(link)] });
    expect(registry.get(links.pending)).toEqual([]);
    unmount();
  });

  it("keeps a replacement draft link when the previous chat's link arrives", () => {
    const shell = newChatShell();
    const links = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      storage: createMemoryStorage(),
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(links.watcher);
    links.request(registry, link);
    const replacement = { ...link, key: caseIssueKey("another-app", project) };
    links.request(registry, replacement);
    registry.set(shell, { issues: [issueLink(link)] });
    expect(links.forDraft(registry, threadRef, link.projectId)).toEqual(replacement);
    unmount();
  });

  it("keeps a pending link across a reload until the chat exists", () => {
    const storage = createMemoryStorage();
    let now = 1_000;
    const beforeReload = createCaseLinkAtoms({
      threadShellAtom: newChatShell,
      storage,
      now: () => now,
    });
    beforeReload.request(AtomRegistry.make(), link);

    const shell = newChatShell();
    const afterReload = createCaseLinkAtoms({
      threadShellAtom: () => shell,
      storage,
      now: () => now,
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(afterReload.watcher);
    expect(registry.get(afterReload.pending)).toHaveLength(1);

    expect(afterReload.forDraft(registry, threadRef, link.projectId)).toEqual(link);
    registry.set(shell, { issues: [issueLink(link)] });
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
