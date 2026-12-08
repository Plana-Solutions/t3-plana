import * as Cloudflare from "@alchemy.run/cloudflare";
import * as RemovalPolicy from "alchemy/RemovalPolicy";

/**
 * Every sandbox's T3 state, under `environments/<environmentId>/`, kept in the EU. Retained on
 * destroy: once sandboxes are deleted when idle, this is the only copy of users' threads.
 */
export const SandboxStateBucket = Cloudflare.R2.Bucket("PlanaSandboxState", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());
