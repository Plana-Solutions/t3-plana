import type { ReactNode } from "react";

import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

export function PlanaAuthPage({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <StandalonePage>
      <StandalonePageHeader title={title} description={description} />
      <div className="mt-6">{children}</div>
    </StandalonePage>
  );
}
