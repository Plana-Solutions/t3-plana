import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { localDocumentsEnabled } from "../plana/localDocuments/LocalDocumentsButton";
import { DocumentsPage } from "../plana/localDocuments/Workspace";

const ProjectSearch = Schema.Struct({
  app: Schema.optionalKey(Schema.NonEmptyString),
  desk: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  title: Schema.String,
});
const isProject = Schema.is(ProjectSearch);

export const Route = createFileRoute("/_chat/$environmentId/documents")({
  validateSearch: (search: Record<string, unknown>): { project?: typeof ProjectSearch.Type } =>
    isProject(search.project) ? { project: search.project } : {},
  beforeLoad: () => {
    if (!localDocumentsEnabled) throw redirect({ to: "/", replace: true });
  },
  component: DocumentsRoute,
});

function DocumentsRoute() {
  const environmentId = EnvironmentId.make(Route.useParams().environmentId);
  const { project } = Route.useSearch();
  return <DocumentsPage environmentId={environmentId} project={project} />;
}
