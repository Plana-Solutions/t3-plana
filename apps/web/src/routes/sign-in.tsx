import { createFileRoute } from "@tanstack/react-router";

import { SignInSurface } from "../components/auth/PlanaAuthPage";

export const Route = createFileRoute("/sign-in")({
  validateSearch: (search: Record<string, unknown>) => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
  }),
  component: SignInRouteView,
});

function SignInRouteView() {
  const { redirect } = Route.useSearch();
  return <SignInSurface redirectTo={redirect} />;
}
