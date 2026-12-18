export const POLICY_PROD_DOMAIN = "policy.planasolutions.ai";
const POLICY_WORKERS_DEV_SUBDOMAIN = "plana-marketing-site.workers.dev";

// Matches upstream infra/relay/src/previewStages.ts (`pr-<n>`), capped at 8 digits so
// `planasandboxwake-planasandboximage-pr-<n>-<16-base32>` never exceeds Daytona's 63-char limit.
const PR_PREVIEW_STAGE_PATTERN = /^pr-[1-9][0-9]{0,7}$/u;
const NUMERIC_PR_STAGE_PATTERN = /^pr-[0-9]+$/u;
// Canonical lowercase DNS-safe stage name: no leading, trailing, or consecutive hyphens (max 48 chars).
const SAFE_STAGE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_STAGE_NAME_LENGTH = 48;

export const isEphemeralPreviewStage = (stage: string): boolean =>
  PR_PREVIEW_STAGE_PATTERN.test(stage);

export const isDurableStage = (stage: string): boolean => !isEphemeralPreviewStage(stage);

export const assertValidStageName = (stage: string): void => {
  if (stage.length > MAX_STAGE_NAME_LENGTH || !SAFE_STAGE_NAME_PATTERN.test(stage)) {
    throw new Error(
      `Invalid stage '${stage}'. Expected canonical lowercase alphanumeric/single-hyphen name (<= ${MAX_STAGE_NAME_LENGTH} chars, no leading/trailing/consecutive hyphens).`,
    );
  }
  if (NUMERIC_PR_STAGE_PATTERN.test(stage) && !PR_PREVIEW_STAGE_PATTERN.test(stage)) {
    throw new Error(
      `Invalid preview stage '${stage}'. Supported ephemeral preview stages are 'pr-<1..99999999>' (no leading zeros, max 8 digits).`,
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
