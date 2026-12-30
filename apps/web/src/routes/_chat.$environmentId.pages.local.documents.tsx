import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute, redirect } from "@tanstack/react-router";

import { localDocumentsEnabled } from "../plana/localDocuments/LocalDocumentsButton";
import { isDocumentProject, type DocumentProject } from "../plana/localDocuments/files";
import { DocumentsPage } from "../plana/localDocuments/Workspace";

export const Route = createFileRoute("/_chat/$environmentId/pages/local/documents")({
  validateSearch: (search: Record<string, unknown>): { project?: DocumentProject } =>
    isDocumentProject(search.project) ? { project: search.project } : {},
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
