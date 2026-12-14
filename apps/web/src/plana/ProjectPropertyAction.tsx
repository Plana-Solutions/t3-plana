import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { PlusIcon, UnlinkIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useDebouncedValue } from "../state/queries";
import { decodeProperties, type ProjectCase, type PropertySelection } from "./projectSidebar.logic";
import { appTool, changeProject, showMoreItems } from "./projectSidebarState";

type Target = {
  readonly environmentId: EnvironmentId;
  readonly appId: string;
  readonly project: ProjectCase;
  readonly unlink?: PropertySelection;
};

export function ProjectPropertyAction(props: Target & { readonly compact?: boolean }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const label = props.unlink ? gt`Unlink property` : gt`Link property`;
  const compact = props.compact || !!props.unlink;
  return (
    <>
      <Button
        type="button"
        variant={compact ? "ghost" : "outline"}
        size={compact ? "icon-xs" : "xs"}
        aria-label={props.unlink ? label + " · " + props.unlink.title : label}
        title={label}
        onClick={() => setOpen(true)}
      >
        {props.unlink ? <UnlinkIcon className="size-3.5" /> : <PlusIcon className="size-3.5" />}
        {!compact && label}
      </Button>
      {open && <PropertyDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

const noSearch = Atom.make(AsyncResult.success<unknown>(null));

function PropertyDialog({
  environmentId,
  appId,
  project,
  unlink,
  onClose,
}: Target & { readonly onClose: () => void }) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const query = useDebouncedValue(search.trim(), 200);
  const pageTool = `${appId}.show_case`;
  const name = `${appId}.properties.list`;
  const args = { query, includeArchived: true };
  const result = useAtomValue(unlink ? noSearch : appTool(environmentId, pageTool, name, args));
  const page = AsyncResult.getOrElse(result, () => null);
  const loading = query !== search.trim() || AsyncResult.isInitial(result);
  const items = decodeProperties(page);
  const rows = page && typeof page === "object" && "items" in page ? page.items : null;
  const available = Array.isArray(rows);
  const more = !!page && typeof page === "object" && "nextCursor" in page && !!page.nextCursor;
  const linked = new Set(project.properties?.map((p) => p.id));
  const create =
    !loading && available && !result.waiting && rows.length === 0 && !!query && !selected.length;
  const submit = async () => {
    if (saving || (!unlink && !selected.length && !create)) return;
    setSaving(true);
    const ok = await changeProject(
      appAtomRegistry,
      environmentId,
      appId,
      project,
      unlink
        ? { action: "unlinkProperties", properties: [unlink.id] }
        : {
            action: "linkProperties",
            properties: selected,
            ...(create ? { create: { title: query } } : {}),
          },
    );
    if (ok) onClose();
    else {
      setSaving(false);
      setFailed(true);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup showCloseButton={!saving} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{unlink ? gt`Unlink property` : gt`Link property`}</DialogTitle>
          <p className="truncate text-sm text-muted-foreground">{project.title}</p>
        </DialogHeader>
        <DialogPanel>
          {unlink ? (
            <p className="text-sm">
              <T>
                Unlink <Var>{unlink.title}</Var> from this project? The property and its files will
                be kept.
              </T>
            </p>
          ) : (
            <>
              <Input
                type="search"
                aria-label={gt`Search properties`}
                placeholder={gt`Search properties`}
                value={search}
                disabled={saving}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setFailed(false);
                }}
              />
              <div className="max-h-[42dvh] overflow-y-auto text-sm" aria-busy={loading}>
                {loading ? (
                  <T>Loading…</T>
                ) : !available ? (
                  <T>Could not load properties.</T>
                ) : !items.length ? (
                  create ? (
                    <T>
                      Create <Var>{query}</Var> and link it to this project?
                    </T>
                  ) : (
                    <T>No properties found.</T>
                  )
                ) : (
                  items.map((property) => {
                    const already = linked.has(property.id);
                    return (
                      <label
                        key={property.id}
                        className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-muted"
                      >
                        <Checkbox
                          checked={already || selected.includes(property.id)}
                          disabled={saving || already || property.archived}
                          onCheckedChange={(checked) =>
                            setSelected((current) =>
                              checked
                                ? [...current, property.id]
                                : current.filter((id) => id !== property.id),
                            )
                          }
                        />
                        <span className="min-w-0 flex-1 break-words">
                          {property.title}
                          {property.subtitle && (
                            <span className="block text-xs text-muted-foreground">
                              {property.subtitle}
                            </span>
                          )}
                        </span>
                        {property.archived && (
                          <span className="text-xs text-muted-foreground">
                            <T>Archived</T>
                          </span>
                        )}
                      </label>
                    );
                  })
                )}
                {!loading && more && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={saving || result.waiting}
                    onClick={() =>
                      showMoreItems(appAtomRegistry, environmentId, pageTool, name, args)
                    }
                  >
                    <T>Show more</T>
                  </Button>
                )}
              </div>
            </>
          )}
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              <T>Could not update property links.</T>
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={saving || (!unlink && !selected.length && !create)}
            onClick={() => void submit()}
          >
            {unlink
              ? gt`Unlink property`
              : create
                ? gt`Create and link`
                : gt({ context: "verb, button" })`Link`}
            {!unlink && selected.length > 0 && ` (${selected.length})`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
