import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";

import {
  PLANA_SHARED_MOUNT_PATH,
  SANDBOX_CLOUDFLARED_PATH,
  SANDBOX_DEFAULT_PORT,
  SANDBOX_LOCAL_STATE_ROOT,
  SANDBOX_LOOPBACK_HOST,
  buildPlanaDaytonaCreateRequest,
  buildSandboxContainerEnv,
  buildT3ConnectLinkArgv,
  buildT3LinkThenServeArgv,
  buildT3LinkThenServeLockArgv,
  buildT3ServerArgv,
  isConnectLinkAuthorizedWithoutPrompt,
  parseConnectLinkPrompt,
  sandboxStateBaseDir,
} from "./sandboxBlueprint.ts";

describe("sandbox blueprint", () => {
  it("builds container env, t3 argv, and parses t3 connect link --headless JSON and text output", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");
    const expectedHome = sandboxStateBaseDir(environmentId, SANDBOX_LOCAL_STATE_ROOT);
    expect(expectedHome).toBe("/var/lib/t3/env-user-sandbox-1");
    expect(expectedHome.startsWith(PLANA_SHARED_MOUNT_PATH)).toBe(false);

    const env = buildSandboxContainerEnv({
      environmentId,
      orgId: "org_123",
      relayUrl: "https://relay.planasolutions.ai",
    });
    expect(env).toEqual({
      T3CODE_HOST: SANDBOX_LOOPBACK_HOST,
      T3CODE_PORT: String(SANDBOX_DEFAULT_PORT),
      T3CODE_HOME: expectedHome,
      T3CODE_NO_BROWSER: "true",
      T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
      T3CODE_CLOUDFLARED_PATH: SANDBOX_CLOUDFLARED_PATH,
      PLANA_MOUNT_PATH: "/mnt/plana",
      PLANA_ENVIRONMENT_ID: "env-user-sandbox-1",
      PLANA_ORG_ID: "org_123",
    });

    expect(buildT3ConnectLinkArgv({ environmentId })).toEqual([
      "t3",
      "connect",
      "link",
      "--headless",
      "--base-dir",
      "/var/lib/t3/env-user-sandbox-1",
    ]);

    expect(buildT3ServerArgv({ environmentId })).toEqual([
      "t3",
      "--host",
      "127.0.0.1",
      "--port",
      "3773",
      "--base-dir",
      "/var/lib/t3/env-user-sandbox-1",
      "--no-browser",
    ]);

    expect(
      parseConnectLinkPrompt(
        [
          "T3 Connect",
          '{"url":"https://accounts.clerk.dev/oauth/device?user_code=JSON-9999","code":"JSON-9999"}',
        ].join("\n"),
      ),
    ).toEqual({
      verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=JSON-9999",
      userCode: "JSON-9999",
    });
    expect(
      parseConnectLinkPrompt('{"url":"https://accounts.clerk.dev/oauth/device","co'),
    ).toBeUndefined();

    expect(
      parseConnectLinkPrompt(
        [
          "Sign in to T3 Connect. Open on any device:",
          "  https://accounts.clerk.dev/oauth/device?user_code=WXYZ-1234",
          "Code: WXYZ-1234",
          "Waiting for approval. Expires in 10 min. Ctrl+C cancels.",
        ].join("\n"),
      ),
    ).toEqual({
      verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=WXYZ-1234",
      userCode: "WXYZ-1234",
    });
    expect(parseConnectLinkPrompt("still starting...")).toBeUndefined();
    expect(
      parseConnectLinkPrompt(
        [
          "Sign in to T3 Connect. Open on any device:",
          "  https://accounts.clerk.dev/oauth/device?user_code=WXYZ-1234",
          "Code: WXYZ-12",
        ].join("\n"),
      ),
    ).toBeUndefined();

    const createRequest = buildPlanaDaytonaCreateRequest({
      environmentId,
      orgId: "org_123",
      ownerUserId: "user_123",
      relayUrl: "https://relay.planasolutions.ai",
    });
    expect(createRequest).toMatchObject({
      environmentId,
      region: "us-east-ash-1",
      persistent: true,
      storageMounts: [{ mountPath: "/mnt/plana" }],
      labels: {
        "plana.org_id": "org_123",
        "t3.environment_id": "env-user-sandbox-1",
        "t3.user_id": "user_123",
      },
    });
  });

  it("builds one link-then-serve process and quotes every path for the shell", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");
    const linkThenServe = buildT3LinkThenServeArgv({ environmentId, ownerUserId: "user_owner" });
    expect(linkThenServe.slice(0, 2)).toEqual(["bash", "-lc"]);
    // Link, then check who linked, then serve: another account is signed out and no server starts.
    const [beforeScript, afterScript] = linkThenServe[2]!.split(/ node -e '[^']+' /u);
    expect(beforeScript).toBe(
      "'t3' 'connect' 'link' '--headless' '--base-dir' '/var/lib/t3/env-user-sandbox-1' & link=$!; " +
        `trap 'kill "$link" 2>/dev/null; exit 143' TERM; wait "$link" || exit 1; ` +
        "if ! T3_SANDBOX_OWNER_USER_ID='user_owner'",
    );
    expect(afterScript).toBe(
      "'/var/lib/t3/env-user-sandbox-1/userdata/secrets/cloud-cli-oauth-token.bin'; then " +
        "echo 'Linked by another account; signing out.' >&2; " +
        "'t3' 'connect' 'logout' '--base-dir' '/var/lib/t3/env-user-sandbox-1'; exit 1; fi; " +
        "exec 't3' '--host' '127.0.0.1' '--port' '3773' '--base-dir' '/var/lib/t3/env-user-sandbox-1' '--no-browser'",
    );

    const hostile = { environmentId, localStateRoot: "/tmp/it's; rm -rf $HOME" };
    const quotedRoot = `'/tmp/it'\\''s; rm -rf $HOME/env-user-sandbox-1`;
    const hostileCommand = buildT3LinkThenServeArgv({
      ...hostile,
      ownerUserId: "user_'; touch /tmp/pwned; '",
    })[2];
    expect(hostileCommand).toContain(`'--base-dir' ${quotedRoot}' &`);
    expect(hostileCommand).toContain(
      `T3_SANDBOX_OWNER_USER_ID='user_'\\''; touch /tmp/pwned; '\\''' node -e`,
    );

    const lock = "'/var/lib/t3/env-user-sandbox-1/userdata/link-then-serve.lock'";
    expect(buildT3LinkThenServeLockArgv({ environmentId })).toEqual([
      "bash",
      "-c",
      `mkdir ${lock} 2>/dev/null && exit 0; ` +
        `age=$(( $(date +%s) - $(stat -c %Y ${lock} 2>/dev/null || echo 0) )); ` +
        `[ "$age" -gt 60 ] && rmdir ${lock} 2>/dev/null; mkdir ${lock} 2>/dev/null`,
    ]);
    expect(buildT3LinkThenServeLockArgv({ environmentId, release: true })[2]).toBe(
      `rmdir ${lock} 2>/dev/null; true`,
    );

    // A cached credential: authorized with no code to approve (JSON and text fallback).
    expect(isConnectLinkAuthorizedWithoutPrompt('{"alreadyAuthorized":true}\n')).toBe(true);
    expect(isConnectLinkAuthorizedWithoutPrompt("T3 Connect\n\n✓ Authorized as a@b.c\n")).toBe(
      true,
    );
    expect(isConnectLinkAuthorizedWithoutPrompt("T3 Connect\n")).toBe(false);
    expect(
      isConnectLinkAuthorizedWithoutPrompt(
        "  https://clerk.example/device\nCode: ABCD\n✓ Authorized as a@b.c\n",
      ),
    ).toBe(false);
    expect(
      isConnectLinkAuthorizedWithoutPrompt(
        '{"url":"https://clerk.example/device","code":"ABCD"}\n{"alreadyAuthorized":true}\n',
      ),
    ).toBe(false);
  });
});
