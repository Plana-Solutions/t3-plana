import { createFileRoute } from "@tanstack/react-router";

import { SetPasswordSurface } from "../components/auth/SetPasswordSurface";

export const Route = createFileRoute("/set-password")({
  validateSearch: (search: Record<string, unknown>) => ({
    reset: typeof search.reset === "string" ? search.reset : undefined,
  }),
  component: SetPasswordRouteView,
});

function SetPasswordRouteView() {
  const { reset } = Route.useSearch();
  return <SetPasswordSurface token={reset} />;
}
