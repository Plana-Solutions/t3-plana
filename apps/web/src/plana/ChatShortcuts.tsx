import type { EnvironmentId, McpAppPagesApp } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

import type { PropertyApp } from "./projectSidebar.logic";
import { documentLibraryTool, hasDocumentLibrary } from "./projectSidebarState";

export function ChatShortcuts({
  environmentId,
  app,
  shown,
}: {
  environmentId: EnvironmentId;
  app: PropertyApp;
  shown: ReadonlyArray<McpAppPagesApp>;
}) {
  const gt = useGT();
  const library =
    shown.find((entry) => entry.id === app.id && hasDocumentLibrary(entry)) ??
    shown.find(hasDocumentLibrary);
  const files = shown
    .find((entry) => entry.id === app.id)
    ?.pages.find((page) => page.sidebar && page.pageTool === app.filesTool);
  const shortcuts = [
    {
      pageTool: app.overviewTool,
      label: app.showPropertyTool ? gt`All projects` : gt`Case dashboard`,
      tint: "text-attention",
      drawing: (
        <>
          <path d="M34 52 79 32 126 52 81 72Z" fill="currentColor" fillOpacity=".12" />
          <path d="M34 42 79 22 126 42 81 62Z" fill="var(--background)" />
          <path d="M34 32 79 12 126 32 81 52Z" fill="var(--background)" />
          <path d="M34 32 79 12 126 32 81 52Z" fill="currentColor" fillOpacity=".08" />
          <path d="M53 32 80 20 106 32 80 44ZM68 26 94 38M82 32 95 26M82 32 68 38" />
        </>
      ),
    },
    {
      pageTool: app.propertyOverviewTool,
      label: gt`All properties`,
      tint: "text-success-foreground",
      drawing: (
        <>
          <path d="M26 69H134M43 69V38L62 19H99L117 38V69ZM43 38H117M62 19L81 38V69M57 69V53H66V69M51 44H57V50H51ZM66 44H72V50H66ZM89 45H96V56H89ZM102 45H109V56H102ZM34 69V54M126 69V49" />
          <path
            d="M34 60c-13 0 0-28 0-28s13 28 0 28ZM126 57c-14 0 0-32 0-32s14 32 0 32Z"
            fill="currentColor"
            fillOpacity=".14"
          />
        </>
      ),
    },
    {
      pageTool: files?.pageTool,
      label: gt`Shared files`,
      tint: "text-info-foreground",
      drawing: (
        <>
          <path
            fill="currentColor"
            fillOpacity=".18"
            d="M45 63V23Q45 18 50 18H69L76 25H109Q114 25 114 30V63Z"
          />
          <rect
            x="53"
            y="27"
            width="54"
            height="32"
            rx="3"
            transform="rotate(-8 80 43)"
            fill="var(--background)"
          />
          <path d="M60 33h27M59 38h38" />
          <path
            d="M45 62L50 40Q51 36 55 36H117Q121 36 120 40L114 63Q113 67 109 67H49Q44 67 45 62Z"
            fill="var(--background)"
          />
          <path fill="currentColor" opacity=".14" d="M45 62L51 37H120L113 66H45Z" />
          <path d="M59 46H77" />
        </>
      ),
    },
    {
      pageTool: library && documentLibraryTool(library),
      label: gt`All working documents`,
      tint: "text-warning-foreground",
      drawing: (
        <>
          <rect
            x="53"
            y="16"
            width="42"
            height="53"
            rx="4"
            transform="rotate(-11 74 43)"
            fill="currentColor"
            fillOpacity=".09"
          />
          <path
            fill="var(--background)"
            d="M68 13H96L108 25V65Q108 69 104 69H68Q64 69 64 65V17Q64 13 68 13ZM96 13V25H108"
          />
          <path d="M73 33H91M73 40H99M73 47H94M73 54H86M91 59L94 52L114 32L119 37L99 57ZM111 35L116 40" />
        </>
      ),
    },
  ];
  if (!shortcuts.some(({ pageTool }) => pageTool)) return null;
  return (
    <nav className="@container mx-auto w-full max-w-(--chat-content-max-width) pb-6">
      <div className="grid grid-cols-2 gap-3 @2xl:grid-cols-4">
        {shortcuts.map(
          ({ pageTool, label, tint, drawing }) =>
            pageTool && (
              <Link
                key={pageTool}
                to="/$environmentId/pages/$pageTool"
                params={{ environmentId, pageTool }}
                search={{}}
                preload="intent"
                className="group flex flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 160 84"
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className={`h-20 w-full bg-linear-to-br from-current/5 to-current/10 @2xl:h-24 ${tint}`}
                >
                  <path
                    d="M20 24H140M20 64H140M42 8V77M118 8V77"
                    strokeDasharray="2 4"
                    opacity=".25"
                  />
                  <g strokeWidth="1.25">{drawing}</g>
                </svg>
                <span className="flex flex-1 items-center justify-between gap-1 px-3 py-2.5 text-sm font-medium">
                  <span className="min-w-0 wrap-anywhere">{label}</span>
                  <ArrowUpRightIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground"
                  />
                </span>
              </Link>
            ),
        )}
      </div>
    </nav>
  );
}
