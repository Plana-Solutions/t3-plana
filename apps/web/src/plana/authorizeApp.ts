import { getPlanaToken } from "../auth/planaAuthClient";
import { resolvePolicyApiUrl } from "./policyApiUrl";

export async function authorizeApp(intent: { message: string; signature: string }) {
  const origin = resolvePolicyApiUrl();
  const token = origin && (await getPlanaToken());
  if (!origin || !token) throw new Error("App authorization unavailable.");
  const response = await fetch(new URL("/v1/app-authorizations", origin), {
    method: "PUT",
    redirect: "error",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(intent),
  });
  if (!response.ok) throw new Error("App authorization refused.");
  return response.json();
}
