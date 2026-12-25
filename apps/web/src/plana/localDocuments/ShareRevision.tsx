import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Button } from "~/components/ui/button";
import { getPlanaToken } from "~/auth/planaAuthClient";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mcpAppPages } from "~/mcpAppPages/state";
import { uploadFolder } from "../FolderImport";
import { resolvePolicyApiUrl } from "../policyApiUrl";
import { exportBody } from "./NativePreview";
import { WORKING_DOCUMENTS_FOLDER, type Draft } from "./files";

export function ShareRevision({
  draft,
  org,
  environmentId,
  app,
  folders,
}: {
  draft: Draft;
  org: { id: string; name: string };
  environmentId: EnvironmentId;
  app: string;
  folders: string[];
}) {
  const gt = useGT();
  const [status, setStatus] = useState<"ready" | "saving" | "shared" | "error">("ready");
  const [progress, setProgress] = useState({ added: 0, skipped: 0 });
  const apiUrl = resolvePolicyApiUrl();
  if (!apiUrl || !draft.id) return null;
  const name =
    draft.name
      .trim()
      .replace(/[\\/:*?"<>|\p{Cc}]/gu, "-")
      .replace(/^\.+/, "")
      .slice(0, 80)
      .trim() || draft.id;
  const roots = folders.length ? [...new Set(folders)] : [""];
  const targets = roots.map((folder) =>
    [folder, WORKING_DOCUMENTS_FOLDER, name + " " + draft.id, "v" + draft.version]
      .filter(Boolean)
      .join("/"),
  );
  const share = async () => {
    const organization = org.name;
    const paths = targets.join("\n");
    if (
      !window.confirm(
        gt`Everyone in ${{ organization }} can read this copy, even if you archive the original. Upload all document files to these folders?` +
          "\n\n" +
          paths,
      )
    )
      return;
    setStatus("saving");
    const files = draft.parts.flatMap((part, index) => {
      const file = new File([exportBody(part)], name + "-" + (index + 1) + "." + part.type);
      return targets.map((target) => ({ file, path: target + "/" + file.name }));
    });
    const result = await uploadFolder(
      { apiUrl, orgId: org.id, getBearerToken: getPlanaToken },
      files,
      progress,
      new AbortController().signal,
      setProgress,
    );
    mcpAppPages.applyPagesChanged(appAtomRegistry, environmentId, { app });
    setStatus(typeof result === "number" ? "error" : "shared");
  };
  if (status === "shared" && progress.skipped > 0) {
    const { added, skipped } = progress;
    return (
      <span role="status">{gt`Uploaded ${{ added }} files. Skipped ${{ skipped }} existing files.`}</span>
    );
  }
  return status === "shared" ? (
    <span role="status">{gt`Copy available in shared files`}</span>
  ) : (
    <>
      <Button
        variant="outline"
        disabled={status === "saving"}
        onClick={() => void share()}
      >{gt`Share a copy`}</Button>
      {status === "error" && (
        <span role="alert">{gt`Upload incomplete. Retry to add any missing files.`}</span>
      )}
    </>
  );
}
