import { InitialThreadIssue, ProjectId, ScopedThreadRef, ThreadIssueKey } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { StateStorage } from "../lib/storage";

const decodeLinks = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const isLegacyLink = Schema.is(
  Schema.Struct({
    link: Schema.Struct({
      threadRef: ScopedThreadRef,
      projectId: ProjectId,
      key: ThreadIssueKey,
      url: InitialThreadIssue.fields.url,
      title: InitialThreadIssue.fields.title,
      displayKey: InitialThreadIssue.fields.displayKey,
    }),
  }),
);

export function migrateCaseLinks(
  drafts: Record<
    string,
    {
      threadId: string;
      projectId: string;
      environmentId: string;
      initialIssue?: InitialThreadIssue;
    }
  >,
  storage: StateStorage,
) {
  const raw = storage.getItem("plana:case-links:pending:v1");
  if (typeof raw !== "string") return;
  const links = Option.getOrUndefined(decodeLinks(raw))?.filter(isLegacyLink) ?? [];
  for (const draft of Object.values(drafts)) {
    const match = links.find(
      ({ link }) =>
        link.threadRef.environmentId === draft.environmentId &&
        link.threadRef.threadId === draft.threadId &&
        link.projectId === draft.projectId,
    );
    if (!match || draft.initialIssue) continue;
    const { key, url, title, displayKey } = match.link;
    draft.initialIssue = { ...key, url, title, displayKey };
  }
}
