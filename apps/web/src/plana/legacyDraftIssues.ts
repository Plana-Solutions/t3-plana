import { InitialThreadIssue, ProjectId, ScopedThreadRef, ThreadIssueKey } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PersistedDraftThreadState } from "../composerDraftStore";
import type { StateStorage } from "../lib/storage";

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const isEntry = Schema.is(
  Schema.Struct({
    link: Schema.Struct({
      threadRef: ScopedThreadRef,
      projectId: ProjectId,
      key: ThreadIssueKey,
      url: InitialThreadIssue.fields.url,
      displayKey: InitialThreadIssue.fields.displayKey,
      title: InitialThreadIssue.fields.title,
    }),
  }),
);

export function migrateLegacyDraftIssues(
  drafts: Readonly<Record<string, PersistedDraftThreadState>>,
  storage: StateStorage,
) {
  if (!Object.values(drafts).some((draft) => draft.initialIssue === undefined)) return drafts;
  const raw = storage.getItem("plana:case-links:pending:v1");
  if (typeof raw !== "string") return drafts;
  const entries = decode(raw);
  if (Option.isNone(entries)) return drafts;
  const links = entries.value.filter(isEntry);
  const migrated = { ...drafts };
  for (const [id, draft] of Object.entries(drafts)) {
    if (draft.initialIssue !== undefined) continue;
    const match = links.find(
      ({ link }) =>
        link.threadRef.environmentId === draft.environmentId &&
        link.threadRef.threadId === draft.threadId &&
        link.projectId === draft.projectId,
    );
    if (!match) continue;
    const { key, url, title, displayKey } = match.link;
    migrated[id] = { ...draft, initialIssue: { ...key, url, title, displayKey } };
  }
  return migrated;
}
