import { ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, SearchIcon, StarIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { SidebarSection } from "../components/sidebar/SidebarSection";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { useLocalStorage } from "../hooks/useLocalStorage";

const LIMIT = 5;
const ids = Schema.Array(Schema.String);
const favoriteTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("chat"), id: ThreadId, title: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("property"), id: Schema.String, title: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("project"),
    desk: Schema.String,
    key: Schema.String,
    title: Schema.String,
  }),
]);
const savedFavorites = Schema.Array(Schema.Struct({ id: Schema.String, target: favoriteTarget }));

export function useSidebarShortcuts(scope: string) {
  const [favorites, setFavorites] = useLocalStorage("plana:favorites:" + scope, [], savedFavorites);
  const [recent, setRecent] = useLocalStorage("plana:recent:" + scope, [], ids);
  return {
    favorites,
    recent,
    toggle({ id, target }: SidebarEntry) {
      setFavorites((current) =>
        current.some((item) => item.id === id)
          ? current.filter((item) => item.id !== id)
          : [...current, { id, target }],
      );
    },
    visit(id: string) {
      setRecent((current) => [id, ...current.filter((key) => key !== id)].slice(0, 50));
    },
  };
}

export interface SidebarEntry {
  target: typeof favoriteTarget.Type;
  id: string;
  title: string;
  active?: boolean;
  render: (visit: () => void, star: ReactNode) => ReactNode;
}

interface CollectionData {
  title: string;
  entries: readonly SidebarEntry[];
  shortcuts?: ReturnType<typeof useSidebarShortcuts>;
  more?: ReactNode;
  empty?: ReactNode;
}

function CollectionRow({
  entry,
  shortcuts,
  onVisit,
}: {
  entry: SidebarEntry;
  shortcuts?: ReturnType<typeof useSidebarShortcuts> | undefined;
  onVisit?: (() => void) | undefined;
}) {
  const gt = useGT();
  const favorite = shortcuts?.favorites.some((item) => item.id === entry.id);
  const star = shortcuts && (
    <div
      className={
        favorite
          ? "shrink-0"
          : "shrink-0 pointer-fine:opacity-0 group-hover/menu-item:opacity-100 group-focus-within/menu-item:opacity-100"
      }
    >
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={favorite ? gt`Remove from favorites` : gt`Add to favorites`}
        onClick={() => shortcuts.toggle(entry)}
      >
        <StarIcon className="size-3.5" fill={favorite ? "currentColor" : "none"} />
      </Button>
    </div>
  );
  return entry.render(() => {
    shortcuts?.visit(entry.id);
    onVisit?.();
  }, star);
}

const SEARCH_PAGE_SIZE = 50;

function CollectionSearch(props: CollectionData & { onVisit: () => void }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(SEARCH_PAGE_SIZE);
  const results = useRef<HTMLDivElement>(null);
  const filter = query.trim().toLocaleLowerCase();
  const matches = filter
    ? props.entries.filter((entry) => entry.title.toLocaleLowerCase().includes(filter))
    : props.entries;
  const hasMoreMatches = matches.length > limit;
  return (
    <>
      <Input
        type="search"
        aria-label={props.title}
        placeholder={gt`Search` + " · " + props.title}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setLimit(SEARCH_PAGE_SIZE);
          results.current?.scrollTo(0, 0);
        }}
      />
      <div ref={results} className="mt-2 min-h-0 overflow-y-auto">
        <SidebarMenu>
          {matches.slice(0, limit).map((entry) => (
            <CollectionRow
              key={entry.id}
              entry={entry}
              shortcuts={props.shortcuts}
              onVisit={props.onVisit}
            />
          ))}
          {!props.entries.length
            ? props.empty
            : !matches.length &&
              !props.more && (
                <SidebarMenuItem>
                  <p className="px-2 py-1 text-xs text-muted-foreground">{gt`No results found.`}</p>
                </SidebarMenuItem>
              )}
          {!hasMoreMatches && props.more}
        </SidebarMenu>
        {hasMoreMatches && (
          <div
            ref={(end) => {
              if (!end) return;
              const observer = new IntersectionObserver(
                ([entry]) => {
                  if (entry?.isIntersecting) setLimit((count) => count + SEARCH_PAGE_SIZE);
                },
                { root: end.parentElement, rootMargin: "0px 0px 240px" },
              );
              observer.observe(end);
              return () => observer.disconnect();
            }}
          />
        )}
      </div>
    </>
  );
}

export function SidebarCollection(
  props: CollectionData & {
    section: string;
    action?: ReactNode;
    showAll?: ReactNode;
    after?: ReactNode;
  },
) {
  const gt = useGT();
  const { entries, shortcuts } = props;
  const [open, setOpen] = useState(false);
  const overflow = entries.length > LIMIT || !!props.more;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const recent =
    shortcuts && props.section !== "favorites"
      ? shortcuts.recent.flatMap((id) => byId.get(id) ?? [])
      : [];
  const visible = [...recent, ...entries.filter((entry) => !recent.includes(entry))].slice(
    0,
    LIMIT,
  );
  const active = entries.find((entry) => entry.active);
  if (active && !visible.includes(active)) visible[LIMIT - 1] = active;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SidebarSection
        section={props.section}
        title={props.title}
        action={
          <>
            {overflow && (
              <PopoverTrigger
                render={<Button size="icon-xs" variant="ghost" />}
                aria-label={gt`Search` + " · " + props.title}
              >
                <SearchIcon className="size-3.5" />
              </PopoverTrigger>
            )}
            {props.action}
          </>
        }
      >
        <SidebarMenu>
          {visible.map((entry) => (
            <CollectionRow key={entry.id} entry={entry} shortcuts={shortcuts} />
          ))}
          {entries.length === 0 && props.empty}
          {props.showAll ??
            (overflow && (
              <SidebarMenuItem>
                <PopoverTrigger render={<SidebarMenuButton size="sm" />}>
                  <ChevronRightIcon className="size-4" />
                  <T>Show all</T>
                </PopoverTrigger>
              </SidebarMenuItem>
            ))}
          {props.after}
        </SidebarMenu>
      </SidebarSection>
      {open && (
        <PopoverPopup
          side="right"
          align="start"
          width="md"
          padding="compact"
          aria-label={props.title}
        >
          <div className="flex max-h-[min(65vh,27rem)] flex-col">
            <CollectionSearch {...props} onVisit={() => setOpen(false)} />
          </div>
        </PopoverPopup>
      )}
    </Popover>
  );
}
