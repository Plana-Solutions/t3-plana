import { createFileRoute } from "@tanstack/react-router";

import { SetPasswordSurface } from "../components/auth/SetPasswordSurface";

export const Route = createFileRoute("/set-password")({
  validateSearch: (search: Record<string, unknown>) => ({
    token: typeof search.token === "string" ? search.token : undefined,
  }),
  component: SetPasswordRouteView,
});

function SetPasswordRouteView() {
  const { token } = Route.useSearch();
  return <SetPasswordSurface token={token} />;
}
