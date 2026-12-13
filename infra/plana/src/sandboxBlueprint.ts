import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Daytona from "@alchemy.run/daytona";
import type { EnvironmentId } from "@t3tools/contracts";
import { SandboxBootPhase } from "@t3tools/contracts/sandbox";
import { CLOUDFLARED_RELEASE_ASSETS } from "@t3tools/shared/cloudflaredRelease";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Daytona requires a wall clock timeout and defaults to pausing after five minutes.
// Active turns renew this deadline through the relay's existing keep-awake signal.
export const DEV_SANDBOX_TIMEOUT_SECONDS = 3600;
const SANDBOX_LOOPBACK_HOST = "127.0.0.1";
const SANDBOX_PORT = 3773;
const SANDBOX_LOCAL_STATE_ROOT = "/var/lib/t3";
const SANDBOX_CLOUDFLARED_PATH = "/usr/local/bin/cloudflared";
// Daytona refuses `earth` for an image as too broad, so the image names one region under it.
export const SANDBOX_IMAGE_REGION = "us-east-ash-1";

export function planaSandboxImageBuildArgs(): Record<string, string> {
  const cloudflared = CLOUDFLARED_RELEASE_ASSETS["linux-x64"]!;
  return {
    CLOUDFLARED_URL: cloudflared.url,
    CLOUDFLARED_SHA256: cloudflared.sha256,
    CLOUDFLARED_PATH: SANDBOX_CLOUDFLARED_PATH,
    T3_STATE_ROOT: SANDBOX_LOCAL_STATE_ROOT,
    R2_MOUNT_INSTALL: Cloudflare.R2.r2MountCapability.install
      .map((line) => line.replace(/^RUN /, ""))
      .join(" && "),
  };
}

const sandboxHome = (environmentId: EnvironmentId) =>
  `${SANDBOX_LOCAL_STATE_ROOT}/${environmentId}`;

export const buildT3ConnectGrantArgv = (input: {
  readonly environmentId: EnvironmentId;
  readonly linkGrant: string;
}): readonly [string, ...Array<string>] => [
  "t3",
  "connect",
  "--grant",
  input.linkGrant,
  "--json",
  "--base-dir",
  sandboxHome(input.environmentId),
];

export const buildServerAnswersProbeArgv = (input: {
  readonly environmentId: EnvironmentId;
}): readonly [string, ...Array<string>] => [
  "sh",
  "-c",
  'curl -fsS "$1" | jq -e --arg id "$2" \'.environmentId == $id\' > /dev/null',
  "sh",
  `http://${SANDBOX_LOOPBACK_HOST}:${SANDBOX_PORT}/.well-known/t3/environment`,
  input.environmentId,
];

/** Pure idempotent sandbox creation input (nothing per-request belongs here). */
export function planaSandboxInput(input: {
  readonly environmentId: EnvironmentId;
  readonly ownerUserId: string;
  readonly orgId: string;
  readonly relayUrl: string;
  readonly backup?: { readonly credentialsUrl: string; readonly token: string };
  readonly projectFiles?: { readonly url: string; readonly token: string };
  readonly development?: boolean;
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Omit<Daytona.CreateSandboxInput, "name" | "wait" | "idempotencyKey"> {
  const worktree =
    input.development && /^wt-([a-f0-9]{32})-[A-Za-z0-9_-]+$/.exec(input.ownerUserId)?.[1];
  return {
    regionId: "earth",
    persistent: true,
    lifecyclePolicy: input.development
      ? {
          idleExpiry: "15 minutes",
          onIdleTimeout: "delete",
          timeout: `${DEV_SANDBOX_TIMEOUT_SECONDS} seconds`,
          onTimeout: "delete",
          wakeOnRequest: false,
        }
      : {
          idleExpiry: "15 minutes",
          onIdleTimeout: "pause",
          timeout: "24 hours",
          onTimeout: "pause",
          wakeOnRequest: false,
        },
    env: {
      ...input.extraEnv,
      ...(worktree ? { PLANA_WORKTREE_ID: worktree } : {}),
      T3CODE_HOST: SANDBOX_LOOPBACK_HOST,
      T3CODE_PORT: String(SANDBOX_PORT),
      T3CODE_HOME: sandboxHome(input.environmentId),
      T3CODE_NO_BROWSER: "true",
      T3CODE_RELAY_URL: input.relayUrl,
      T3CODE_CLOUDFLARED_PATH: SANDBOX_CLOUDFLARED_PATH,
      T3CODE_ENVIRONMENT_ID: input.environmentId,
      ...(input.backup
        ? {
            PLANA_BACKUP_CREDENTIALS_URL: input.backup.credentialsUrl,
            PLANA_BACKUP_TOKEN: input.backup.token,
          }
        : {}),
      ...(input.projectFiles
        ? {
            PLANA_PROJECT_FILES_URL: input.projectFiles.url,
            PLANA_PROJECT_FILES_TOKEN: input.projectFiles.token,
          }
        : {}),
    },
    labels: {
      ...(worktree ? { "plana.worktree": worktree } : {}),
      "plana.org_id": input.orgId,
      "t3.environment_id": input.environmentId,
      "t3.user_id": input.ownerUserId,
    },
  };
}

const decodeSandboxBootPhaseOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(SandboxBootPhase),
);

export const decodeSandboxBootPhase = (raw: string): SandboxBootPhase | null =>
  raw.trim() ? Option.getOrNull(decodeSandboxBootPhaseOption(raw.trim())) : null;
