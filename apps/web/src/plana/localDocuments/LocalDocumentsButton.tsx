import { useGT } from "gt-react";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { BookmarkIcon, FilesIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { Button } from "~/components/ui/button";

export const localDocumentsEnabled =
  import.meta.env.DEV &&
  !!import.meta.env.VITE_HOSTED_APP_CHANNEL &&
  typeof location !== "undefined" &&
  ["localhost", "127.0.0.1"].includes(location.hostname);

export type Source =
  | { kind: "answer"; text: string; thread: ScopedThreadRef | null; run: string | null }
  | { kind: "html"; title: string; environmentId: EnvironmentId; attachmentId: string }
  | { kind: "library" };

const Workspace = lazy(() => import("./Workspace"));

export function LocalDocumentsButton({ source }: { source: Source }) {
  const [open, setOpen] = useState(false);
  const library = source.kind === "library";
  const gt = useGT();
  const label = library ? gt`Working documents` + " · " + gt`Local` : gt`Save answer`;
  return (
    <>
      <Button
        type="button"
        size={library ? "compact" : "xs"}
        variant={source.kind === "html" ? "glass" : "ghost"}
        onClick={() => setOpen(true)}
        title={label}
      >
        {library ? <FilesIcon /> : <BookmarkIcon />}
        {label}
      </Button>
      {open && (
        <Suspense fallback={null}>
          <Workspace source={source} close={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
