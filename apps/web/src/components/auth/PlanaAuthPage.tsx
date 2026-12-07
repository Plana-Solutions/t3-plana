import type { ReactNode } from "react";

import { PlanaLogo } from "../../plana/PlanaLogo";
import { StandalonePage } from "../ui/standalone-page";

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
      <div className="mx-auto max-w-sm">
        <PlanaLogo className="h-5 w-auto text-foreground" />
        <h1 className="mt-6 text-xl leading-tight font-semibold">{title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{description}</p>
        <div className="mt-6">{children}</div>
      </div>
    </StandalonePage>
  );
}
