import type { EnvironmentId } from "@t3tools/contracts";
import { municipalApp } from "@t3tools/shared/planaAssessment";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { MapPinIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "../components/ui/combobox";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Label } from "../components/ui/label";
import { mcpAppEnvironment } from "../state/mcpApps";
import { useAtomCommand } from "../state/use-atom-command";
import { FolderImport } from "./FolderImport";

type Kind = "address" | "property";
type Selection = { kind: Kind; query: string; id: string };
const suggestions = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
});
const parcel = Schema.Struct({ property: Schema.String, address: Schema.optional(Schema.String) });
const created = Schema.Struct({ key: Schema.String });

export function MunicipalIntake({
  environmentId,
  app,
  pageTool,
  folder,
  close,
  onCreated,
}: {
  environmentId: EnvironmentId;
  app: string;
  pageTool: string;
  folder: string;
  close: () => void;
  onCreated?: (record: unknown) => void;
}) {
  const gt = useGT();
  const call = useAtomCommand(mcpAppEnvironment.callTool, { reportFailure: false });
  const [values, setValues] = useState({ address: "", property: "" });
  const [selection, setSelection] = useState<Selection | null>(null);
  const [search, setSearch] = useState<{
    kind: Kind;
    query: string;
    items: typeof suggestions.Type.items;
  } | null>(null);
  const [pendingApproval, setPendingApproval] = useState(false);
  const [error, setError] = useState("");
  const files = useRef<Array<{ sandboxPath: string; size: number }>>([]);
  const request = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop pending registry requests when the app page closes.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      request.current?.abort();
    },
    [],
  );
  const resetRequest = () => {
    clearTimeout(timer.current);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSearch(null);
    setError("");
    return controller.signal;
  };
  const lookup = async (
    tool: "suggest" | "resolve",
    args: Record<string, string>,
    signal: AbortSignal,
  ) => {
    const name = app + ".properties." + tool;
    // Hosted Executor lists pages only. Municipal Dev's two registry reads use its app gateway.
    const result = await call(
      {
        environmentId,
        input:
          app === municipalApp
            ? { pageTool, name, arguments: args }
            : { pageTool, readOnlyName: name, arguments: args },
      },
      { signal },
    );
    return result._tag === "Success" && !result.value.isError
      ? result.value.structuredContent
      : null;
  };
  function change(kind: Kind, value: string) {
    const signal = resetRequest();
    setSelection(null);
    setValues({ address: "", property: "", [kind]: value });
    const query = value.trim().toLowerCase();
    if (query.length < 3) return;
    timer.current = setTimeout(async () => {
      const result = await lookup("suggest", { kind, query }, signal);
      if (signal.aborted) return;
      if (!Schema.is(suggestions)(result)) setError(gt`Property search failed. Try again.`);
      else if (!result.items.length) setError(gt`No matching property in this municipality.`);
      else setSearch({ kind, query, items: result.items });
    }, 250);
  }
  async function select(hit: Selection) {
    const signal = resetRequest();
    const result = await lookup("resolve", hit, signal);
    if (signal.aborted) return;
    if (!Schema.is(parcel)(result)) {
      setError(gt`Property search failed. Try again.`);
      return;
    }
    setValues({ address: result.address ?? "", property: result.property });
    setSelection(hit);
  }
  const field = (kind: Kind, label: string) => {
    const matches = search?.kind === kind ? search : null;
    const items = matches?.items ?? [];
    return (
      <div className="grid gap-1.5">
        <Label htmlFor={"case-" + kind}>{label}</Label>
        <Combobox
          items={items.map((item) => item.id)}
          filter={null}
          value={null}
          inputValue={values[kind]}
          open={!!matches}
          onOpenChange={(open) => {
            if (!open && matches) setSearch(null);
          }}
          onInputValueChange={(value, details) => {
            if (details.reason === "input-change") change(kind, value);
          }}
          onValueChange={(id) => {
            if (id && matches) void select({ kind, query: matches.query, id });
          }}
        >
          <ComboboxInput
            id={"case-" + kind}
            showTrigger={false}
            maxLength={100}
            autoComplete="off"
          />
          <ComboboxPopup>
            <ComboboxList>
              {items.map((item) => (
                <ComboboxItem key={item.id} value={item.id}>
                  <MapPinIcon />
                  {item.label}
                </ComboboxItem>
              ))}
            </ComboboxList>
          </ComboboxPopup>
        </Combobox>
      </div>
    );
  };
  if (pendingApproval)
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`New case`}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p role="status">
              <T>Waiting for approval</T>
            </p>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    );
  return (
    <FolderImport
      environmentId={environmentId}
      app={app}
      destination={{
        title: gt`New case`,
        folder,
        allowFolders: true,
        maxFiles: 100,
        close,
        onAdded: (path, size) => files.current.push({ sandboxPath: "files/" + path, size }),
        form: {
          fields: (
            <div className="grid gap-3">
              {field("address", gt`Address`)}
              {field("property", gt`Property designation`)}
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </div>
          ),
          disabled: !selection,
          label: gt`Create case`,
          submit: async (signal) => {
            if (!selection || pendingApproval || signal.aborted) return false;
            setError("");
            const result = await call(
              {
                environmentId,
                input: {
                  pageTool,
                  name: app + ".cases.create",
                  arguments: {
                    draftId: folder.slice("Projects/".length),
                    selection,
                    files: files.current,
                  },
                },
              },
              { signal },
            );
            if (
              result._tag === "Success" &&
              !result.value.isError &&
              Schema.is(created)(result.value.structuredContent)
            ) {
              if (!signal.aborted) onCreated?.(result.value.structuredContent);
              return true;
            }
            if (signal.aborted) return false;
            if (
              JSON.stringify(
                result._tag === "Success" ? result.value : (result.cause ?? null),
              ).includes("approval-required")
            ) {
              setPendingApproval(true);
              return false;
            }
            setError(gt`Could not confirm creation. Check the case list before retrying.`);
            return false;
          },
        },
      }}
    />
  );
}
