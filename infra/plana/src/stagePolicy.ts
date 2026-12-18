export const POLICY_PROD_DOMAIN = "policy.planasolutions.ai";
const POLICY_WORKERS_DEV_SUBDOMAIN = "plana-marketing-site.workers.dev";

// Matches upstream infra/relay/src/previewStages.ts (`pr-<n>`) so relay's PreviewTunnelSweep
// tears down preview tunnels and DNS records cleanly alongside PlanaPolicy and PlanaSandboxWake.
const PR_PREVIEW_STAGE_PATTERN = /^pr-[1-9][0-9]*$/u;
const SAFE_STAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/u;

export const isEphemeralPreviewStage = (stage: string): boolean =>
  PR_PREVIEW_STAGE_PATTERN.test(stage);

export const isDurableStage = (stage: string): boolean => !isEphemeralPreviewStage(stage);

export const assertValidStageName = (stage: string): void => {
  if (!SAFE_STAGE_NAME_PATTERN.test(stage)) {
    throw new Error(
      `Invalid stage '${stage}'. Expected lowercase alphanumeric/hyphen name matching ${SAFE_STAGE_NAME_PATTERN.source}.`,
    );
  }
};

export const assertPreviewStage = (stage: string): void => {
  if (!isEphemeralPreviewStage(stage)) {
    throw new Error(
      `Stage '${stage}' is not an ephemeral preview stage. Use 'pr-<n>' (aligned with relay PreviewTunnelSweep).`,
    );
  }
};

export const policyWorkersDevOrigin = (stage: string): string =>
  `https://plana-policy-api-${stage}.${POLICY_WORKERS_DEV_SUBDOMAIN}`;

export const policyStageOrigin = (stage: string): string =>
  stage === "prod" ? `https://${POLICY_PROD_DOMAIN}` : policyWorkersDevOrigin(stage);

export const relayPreviewOrigin = (stage: string): string =>
  `https://relay-${stage}.planasolutions.ai`;
