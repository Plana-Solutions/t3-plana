import * as Schema from "effect/Schema";
import type { ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SidebarGroup, SidebarMenuItem } from "../ui/sidebar";

export function SidebarSection({
  section,
  title,
  action,
  nested,
  children,
}: {
  readonly section: string;
  readonly title: ReactNode;
  readonly action?: ReactNode;
  readonly nested?: boolean;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useLocalStorage(
    `t3code:sidebar:${section}-expanded`,
    true,
    Schema.Boolean,
  );
  const toggle = (
    <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded((open) => !open)}>
      {title}
    </CollapsibleSectionHeader>
  );

  if (nested) {
    return (
      <>
        <SidebarMenuItem>
          <h3>{toggle}</h3>
        </SidebarMenuItem>
        {expanded && children}
      </>
    );
  }
  return (
    <SidebarGroup>
      <div className="flex items-center pe-2">
        <h2 className="min-w-0 flex-1">{toggle}</h2>
        {action}
      </div>
      {expanded && children}
    </SidebarGroup>
  );
}
