import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import { CLOUDFLARED_VERSION } from "@t3tools/shared/relayClient";

import {
  buildT3ConnectGrantArgv,
  planaSandboxImageBuildArgs,
  planaSandboxInput,
} from "./sandboxBlueprint.ts";

describe("sandbox blueprint", () => {
  it("bakes in the cloudflared release the server pins", () => {
    expect(planaSandboxImageBuildArgs().CLOUDFLARED_URL).toContain(
      `/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`,
    );
  });

  it("deletes idle dev sandboxes without the default five-minute pause or implicit wake", () => {
    const input = {
      environmentId: EnvironmentId.make("env-dev-1"),
      ownerUserId: "user-1",
      orgId: "org-1",
      relayUrl: "https://relay.example.com",
    };
    expect(planaSandboxInput({ ...input, development: true }).lifecyclePolicy).toEqual({
      idleExpiry: "15 minutes",
      onIdleTimeout: "delete",
      timeout: "3600 seconds",
      onTimeout: "delete",
      wakeOnRequest: false,
    });
    expect(planaSandboxInput(input).lifecyclePolicy).toEqual({
      idleExpiry: "15 minutes",
      onIdleTimeout: "pause",
      timeout: "24 hours",
      onTimeout: "pause",
      wakeOnRequest: false,
    });
  });

  it("builds the sandbox input and the t3 connect --grant command", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");

    expect(buildT3ConnectGrantArgv({ environmentId, linkGrant: "grant-1" })).toEqual([
      "t3",
      "connect",
      "--grant",
      "grant-1",
      "--json",
      "--base-dir",
      "/var/lib/t3/env-user-sandbox-1",
    ]);

    const sandboxInput = planaSandboxInput({
      environmentId,
      orgId: "org_123",
      ownerUserId: "user_123",
      relayUrl: "https://relay.planasolutions.ai",
      extraEnv: { T3CODE_POLICY_URL: "https://policy.example.com", T3CODE_HOME: "/elsewhere" },
    });
    expect(sandboxInput).toMatchObject({
      regionId: "earth",
      persistent: true,
      lifecyclePolicy: { onIdleTimeout: "pause", onTimeout: "pause", wakeOnRequest: false },
      env: {
        T3CODE_POLICY_URL: "https://policy.example.com",
        T3CODE_HOST: "127.0.0.1",
        T3CODE_PORT: "3773",
        T3CODE_HOME: "/var/lib/t3/env-user-sandbox-1",
        T3CODE_NO_BROWSER: "true",
        T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
        T3CODE_CLOUDFLARED_PATH: "/usr/local/bin/cloudflared",
        T3CODE_ENVIRONMENT_ID: "env-user-sandbox-1",
      },
      labels: {
        "plana.org_id": "org_123",
        "t3.environment_id": "env-user-sandbox-1",
        "t3.user_id": "user_123",
      },
    });
    expect(sandboxInput.env).not.toHaveProperty("PLANA_BACKUP_TOKEN");
  });
});
